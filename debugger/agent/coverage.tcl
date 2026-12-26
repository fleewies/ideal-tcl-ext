# Tcl/Tk debug agent: code coverage.
#
# Part of debugger/agent.tcl, which sources the files of debugger/agent/ in
# order (see "Modules" there) into the ::tcldbg namespace.
# Specification: docs/specs/coverage.md

# ---------------------------------------------------------------- Coverage
#
# Off unless the adapter sent `coverage <file>` (see requests.tcl): then the
# program runs without stops, and `source` loads a copy of each of the user's
# files with a marker (covMarker) before the commands that start a line. The
# markers are plain `set` commands that Tcl compiles: no trace, so the program
# runs at nearly its normal speed. They add no line, so line numbers stay.
# When the program ends the lines that ran, and the lines that have a marker
# (those that could run), are written to <file> as JSON.

namespace eval ::tcldbg {
    # Output file of the coverage run, "" when off.
    variable covFile {}
    # 1 in a coverage run, also once the result is written.
    variable covOn 0
    # covHit(<file id>,<line>) -> 1, set by the markers.
    variable covHit
    array set covHit {}
    # covId(<fileKey>) -> file id; covPath(<file id>) -> file name;
    # covExe(<file id>) -> dict of the lines that have a marker.
    variable covId
    array set covId {}
    variable covPath
    array set covPath {}
    variable covExe
    array set covExe {}
    # covName(<file id>) -> the name given to `source`; covTemp, covKept
    # (<file id>) -> the copy with markers, deleted once read / at the end.
    variable covName
    array set covName {}
    variable covTemp
    array set covTemp {}
    variable covKept
    array set covKept {}
    # covLoaded(<file id>), covCopy(<file id>): the text last loaded, and what
    # covInstrument returned for it.
    variable covLoaded
    array set covLoaded {}
    variable covCopy
    array set covCopy {}
    # covProcs(<proc>) -> index of the argument that the proc runs as a script
    # with `uplevel`, or -1. For the procs of the user's files.
    variable covProcs
    array set covProcs {}
    # The commands of covRoles that a proc of the program may hide.
    variable covKnown {
        proc if expr while for foreach lmap time timerate catch eval uplevel apply try switch namespace dict
        class body test
    }
}

# Replaces `source` (once the program is about to run).
proc ::tcldbg::covStart {} {
    set ::tcldbg::covOn 1
    rename ::source ::tcldbg::covRealSource
    proc ::source {args} {
        if {[catch {::tcldbg::covPrepare $args} ::tcldbg::covTmp] || $::tcldbg::covTmp eq ""} {
            set tmp {}
            set cmd [list ::tcldbg::covRealSource {*}$args]
        } else {
            set tmp $::tcldbg::covTmp
            set cmd [list ::tcldbg::covRealSource -encoding utf-8 $tmp]
        }
        set code [catch {uplevel 1 $cmd} res opts]
        if {$code == 1} {
            # (Wrong number of arguments: Tcl names the command.)
            set res [string map {::tcldbg::covRealSource source} $res]
            set opts [::tcldbg::covErrorOptions $opts $tmp [lindex $args end]]
        }
        dict incr opts -level
        return -options $opts $res
    }
}

# Writes the copy with markers of the file that `source {*}$words` loads.
# Returns its name, or "" for a file that is not the user's code.
proc ::tcldbg::covPrepare {words} {
    variable covId
    variable covPath
    variable covExe
    variable covName
    variable covTemp
    variable covKept
    variable covLoaded
    variable covCopy
    set name [lindex $words end]
    set enc [encoding system]
    if {[package vsatisfies [info patchlevel] 9-]} {
        set enc utf-8
    }
    if {[llength $words] == 3 && [string match {-e*} [lindex $words 0]]} {
        set enc [lindex $words 1]
    } elseif {[llength $words] != 1} {
        return {}
    }
    set path [file normalize $name]
    set key [keyOf $path]
    if {$key eq ""} {
        return {}
    }
    set f [open $path r]
    try {
        # (`source` stops at a Ctrl-Z too.)
        chan configure $f -encoding $enc -eofchar \x1a
        set text [read $f]
    } finally {
        close $f
    }
    if {[string index $text 0] eq "\ufeff"} {
        set text [string range $text 1 end]
    }
    if {![info exists covId($key)]} {
        set covId($key) [array size covId]
        set covPath($covId($key)) $path
        set covExe($covId($key)) {}
    }
    set id $covId($key)
    set covName($id) $name
    # `package require` loads the same pkgIndex.tcl files again and again: from
    # the second time, the copy stays until the program ends.
    if {[info exists covLoaded($id)] && $covLoaded($id) eq $text} {
        if {[info exists covKept($id)] && [file exists $covKept($id)]} {
            return $covKept($id)
        }
        set again 1
    } else {
        set again 0
        if {[info exists covKept($id)]} {
            catch {file delete $covKept($id)}
            unset covKept($id)
        }
        if {[catch {covInstrument $text $id} r]} {
            puts stderr "Tcl coverage: $name is not covered: $r"
            return {}
        }
        set covLoaded($id) $text
        set covCopy($id) $r
    }
    lassign $covCopy($id) text lines
    set covExe($id) [dict merge $covExe($id) $lines]
    set f [file tempfile tmp tclcoverage.tcl]
    try {
        chan configure $f -encoding utf-8 -translation lf
        puts -nonewline $f "::tcldbg::covBegin $id;$text"
    } finally {
        close $f
    }
    if {$again} {
        set covKept($id) $tmp
    } else {
        set covTemp($id) $tmp
    }
    return $tmp
}

# First command of a file with markers: from now on [info script] is the
# user's file. (Tcl has read the whole copy: it is not needed any more, and
# the program may exit before `source` returns.)
proc ::tcldbg::covBegin {id} {
    variable covTemp
    info script $::tcldbg::covName($id)
    if {[info exists covTemp($id)]} {
        catch {file delete $covTemp($id)}
        unset covTemp($id)
    }
}

# The options of an error in a sourced file, as without coverage: the error
# trace names the user's file and has neither markers nor frames of the agent.
proc ::tcldbg::covErrorOptions {opts tmp name} {
    set info [dict get $opts -errorinfo]
    set i [string last "\"::tcldbg::covRealSource " $info]
    if {$i >= 0} {
        set info [string range $info 0 $i-1]
        if {![regsub {\n    invoked from within\n$} $info {} info]} {
            # The file cannot be read: Tcl starts the trace at `source`.
            dict unset opts -errorinfo
            return $opts
        }
    }
    if {$tmp ne ""} {
        set info [string map [list "(file \"$tmp\"" "(file \"$name\""] $info]
    }
    dict set opts -errorinfo [covClean $info]
    return $opts
}

# A text of the program (error trace, output) without the markers. A command
# in an error trace is cut after 150 characters, maybe in a marker.
proc ::tcldbg::covClean {text} {
    if {[string first ::set $text] < 0} {
        return $text
    }
    regsub -all {::set ::tcldbg::covHit\(\d+,\d+\) 1;} $text {} text
    regsub -all {::set ::t[\w:(,) ]*\.\.\."} $text {..."} text
    return $text
}

# Writes the result. Called when the program exits.
proc ::tcldbg::covWrite {} {
    variable covFile
    variable covHit
    variable covPath
    variable covExe
    set out $covFile
    set covFile {}
    foreach {- tmp} [concat [array get ::tcldbg::covTemp] [array get ::tcldbg::covKept]] {
        catch {file delete $tmp}
    }
    if {$out eq ""} {
        return
    }
    array set executed {}
    foreach name [array names covHit] {
        lassign [split $name ,] id line
        lappend executed($id) $line
    }
    set items {}
    foreach id [lsort -integer [array names executed]] {
        set lines [lsort -integer $executed($id)]
        set all [lsort -integer [dict keys $covExe($id)]]
        lappend items "[jstr [covName $covPath($id)]]:[jobj executed r [jarr $lines] executable r [jarr $all]]"
    }
    set json [jobj version n 1 files r "\{[join $items ,]\}"]
    if {[catch {
        set f [open $out w]
        try {
            chan configure $f -encoding utf-8
            puts $f $json
        } finally {
            close $f
        }
    } err]} {
        puts stderr "Tcl coverage: cannot write $out: $err"
    }
}

# File names are in the system encoding (in a C locale, the bytes of a UTF-8
# name as Latin-1 characters): the JSON is UTF-8.
proc ::tcldbg::covName {path} {
    # (Not on Windows: names are Unicode there, whatever the code page.)
    if {$::tcl_platform(platform) ne "windows" && [encoding system] ne "utf-8" && ![catch {encoding convertfrom utf-8 [encoding convertto [encoding system] $path]} name]} {
        return $name
    }
    return $path
}

# ---------------------------------------------------------------- Markers
#
# covInstrument reads a file once, by index in its text (nothing is copied,
# and the time does not grow with the square of the size of a block). Only
# the words that are known to be scripts are entered: a marker in a braced
# word that is data would change the program. A script that Tcl could not
# parse (an unclosed brace...) is left as it is from that point.
#
# State while a file is read: covText, its text; covMarks, the list of
# {index line} of the markers; covPos and covLine, an index and its line.

# Returns {<text with markers> <dict of the lines that have one>}.
proc ::tcldbg::covInstrument {text id} {
    variable covText $text
    variable covMarks {}
    variable covPos 0
    variable covLine 1
    # Itcl's `class` and tcltest's `test` are common names: only in files
    # that seem to use these packages.
    variable covItcl [expr {[info commands ::itcl::class] ne "" || [regexp -nocase {itcl} $text]}]
    variable covTest [regexp {tcltest} $text]
    # Commands of covRoles that the program defines itself.
    variable covHidden [lmap c $::tcldbg::covKnown {
        if {![llength [info procs ::$c]]} continue
        set c
    }]
    covFindProcs
    covTry covScript 0 [expr {[string length $text] - 1}] 0
    set out {}
    set lines {}
    set from 0
    foreach {at line} $covMarks {
        append out [string range $text $from $at-1] "::set ::tcldbg::covHit($id,$line) 1;"
        dict set lines $line 1
        set from $at
    }
    append out [string range $text $from end]
    set covText {}
    set covMarks {}
    return [list $out $lines]
}

# Runs a command of this section, ignoring a syntax error of the text.
proc ::tcldbg::covTry {args} {
    try {
        {*}$args
    } trap {TCLDBG SYNTAX} {} {
    }
}

proc ::tcldbg::covSyntax {} {
    throw {TCLDBG SYNTAX} "syntax error"
}

# Notes the procs of the text in covProcs: a proc that only uses a parameter
# as the script of `uplevel` is a control structure (`repeat 3 {...}`).
# A proc named as a command of covRoles hides it in this file.
proc ::tcldbg::covFindProcs {} {
    variable covText
    variable covProcs
    variable covKnown
    variable covHidden
    set end [string length $covText]
    set at 0
    while {[regexp -indices -start $at {(?n)^[ \t]*(proc)[ \t]} $covText all p]} {
        set at [expr {[lindex $all 1] + 1}]
        if {[catch {covCommand [lindex $p 0] [expr {$end - 1}] 0} r]} continue
        lassign $r words
        if {[llength $words] != 4} continue
        lassign [lmap w $words {covWord $w}] - name params body
        set name [namespace tail $name]
        if {$name in $covKnown} {
            lappend covHidden $name
            continue
        }
        set found -1
        if {[string first uplevel $body] >= 0 && ![catch {llength $params}]} {
            set k 0
            foreach p $params {
                incr k
                if {[catch {lindex $p 0} v] || ![regexp {^\w+$} $v] || $v eq "args"} continue
                set all [regexp -all "\\m$v\\M" $body]
                set run [regexp -all "\\muplevel\\s+(?:#?\\d+\\s+|\\\$\\w+\\s+)?\\\$(?:$v\\M|\\{$v\\})(?=\\s*(?:\$|\[\]\n;\}\]))" $body]
                if {$all > 0 && $all == $run} {
                    set found $k
                }
            }
        }
        if {[info exists covProcs($name)] && $covProcs($name) != $found} {
            # Two procs of that name: not known which one is called.
            set found -1
        }
        set covProcs($name) $found
    }
}

# Puts a marker before the command at index i, unless a command that starts
# before it on the same line, and always runs first, has one (last: the line
# of that marker). Returns the line.
proc ::tcldbg::covMark {i last} {
    variable covText
    variable covMarks
    variable covPos
    variable covLine
    if {$i < $covPos} {
        set covPos 0
        set covLine 1
    }
    if {$i > $covPos} {
        incr covLine [regexp -all \n [string range $covText $covPos $i-1]]
        set covPos $i
    }
    if {$covLine != $last} {
        lappend covMarks $i $covLine
    }
    return $covLine
}

# Marks the commands of the script at a..b. last: see covMark. ctx: "oo" or
# "itcl" for the body of a class definition.
proc ::tcldbg::covScript {a b last {ctx {}}} {
    set i $a
    while {[set i [covSkip $i $b]] <= $b} {
        lassign [covCommand $i $b 0] words next
        set last [covMark $i $last]
        covWords $words $last $ctx
        set i $next
    }
}

# Index of the next command of a script: skips blanks, `;` and comments.
proc ::tcldbg::covSkip {i b} {
    variable covText
    while {$i <= $b} {
        if {[regexp -indices -start $i {\A(?:[\s;]|\\\n)+} $covText m]} {
            set i [expr {[lindex $m 1] + 1}]
        } elseif {[string index $covText $i] eq "#"} {
            # (A final \ continues the comment.)
            regexp -indices -start $i {\A(?:[^\\\n]|\\.)*} $covText m
            set i [expr {[lindex $m 1] + 1}]
        } else {
            break
        }
    }
    return $i
}

# Reads the command at index i of a script that ends at b. nested: the script
# is a [substitution], which ends at a `]`. Returns {words next}: next is the
# index of the character that ends the command, and a word is {kind first last
# expanded}, first..last being the text without braces or quotes.
proc ::tcldbg::covCommand {i b nested} {
    variable covText
    set words {}
    while 1 {
        if {[regexp -indices -start $i {\A(?:[ \t\r\f\v]|\\\n)+} $covText m]} {
            set i [expr {[lindex $m 1] + 1}]
        }
        set c [string index $covText $i]
        if {$i > $b || $c eq "\n" || $c eq ";" || ($nested && $c eq "\]")} {
            return [list $words $i]
        }
        set expand 0
        if {$c eq "\{" && [string range $covText $i $i+2] eq "{*}"
                && $i + 3 <= $b && ![string is space [string index $covText $i+3]]} {
            set expand 1
            incr i 3
            set c [string index $covText $i]
        }
        if {$c eq "\{"} {
            set e [covBrace $i]
            lappend words [list brace [expr {$i + 1}] [expr {$e - 1}] $expand]
        } elseif {$c eq "\""} {
            set e [covUntil [expr {$i + 1}] \"]
            lappend words [list quote [expr {$i + 1}] [expr {$e - 1}] $expand]
        } else {
            set e [covBare $i $b $nested]
            lappend words [list bare $i $e $expand]
        }
        if {$e > $b} {
            covSyntax
        }
        set i [expr {$e + 1}]
        if {$i <= $b && ![string is space [string index $covText $i]] && [string index $covText $i] ne ";"
                && !($nested && [string index $covText $i] eq "\]")
                && [string range $covText $i $i+1] ne "\\\n"} {
            covSyntax
        }
    }
}

# Index of the brace that closes the one at index i.
proc ::tcldbg::covBrace {i} {
    variable covText
    set depth 0
    while {[regexp -indices -start $i {[\\{}]} $covText m]} {
        set i [lindex $m 0]
        switch -- [string index $covText $i] {
            \\ { incr i }
            \{ { incr depth }
            \} {
                if {[incr depth -1] == 0} {
                    return $i
                }
            }
        }
        incr i
    }
    covSyntax
}

# Index of the character `close` (a quote or a parenthesis) that ends the
# text at index i.
proc ::tcldbg::covUntil {i close} {
    variable covText
    while {[regexp -indices -start $i {[\\\[$")]} $covText m]} {
        set i [lindex $m 0]
        set c [string index $covText $i]
        if {$c eq $close} {
            return $i
        }
        switch -- $c {
            \\ { incr i }
            \[ { set i [covBracket $i] }
            \$ { set i [covDollar $i] }
        }
        incr i
    }
    covSyntax
}

# Last index of the bare word at index i.
proc ::tcldbg::covBare {i b nested} {
    variable covText
    while {[regexp -indices -start $i {[\\\[$;\s\]]} $covText m]} {
        set i [lindex $m 0]
        if {$i > $b} break
        switch -- [string index $covText $i] {
            \\ {
                if {[string index $covText $i+1] eq "\n"} {
                    return [expr {$i - 1}]
                }
                incr i
            }
            \[ { set i [covBracket $i] }
            \$ { set i [covDollar $i] }
            \] {
                if {$nested} {
                    return [expr {$i - 1}]
                }
            }
            default { return [expr {$i - 1}] }
        }
        incr i
    }
    return $b
}

# Index of the `]` that closes the bracket at index i.
proc ::tcldbg::covBracket {i} {
    variable covText
    set end [expr {[string length $covText] - 1}]
    incr i
    while {[set i [covSkip $i $end]] <= $end} {
        if {[string index $covText $i] eq "\]"} {
            return $i
        }
        set i [lindex [covCommand $i $end 1] 1]
    }
    covSyntax
}

# Last index of the variable name after the $ at index i, for the names that
# can hold a blank or a bracket: ${name} and $array(index).
proc ::tcldbg::covDollar {i} {
    variable covText
    if {[string index $covText $i+1] eq "\{"} {
        set e [string first \} $covText $i]
        if {$e < 0} covSyntax
        return $e
    }
    if {[regexp -indices -start $i {\A\$(?:\w|::+)*\(} $covText m]} {
        return [covUntil [expr {[lindex $m 1] + 1}] )]
    }
    return $i
}

# The text of a word ("" for no word).
proc ::tcldbg::covWord {w} {
    variable covText
    if {$w eq ""} {
        return {}
    }
    return [string range $covText [lindex $w 1] [lindex $w 2]]
}

# Marks the scripts in the words of a command.
proc ::tcldbg::covWords {words last ctx} {
    set roles {}
    if {1 ni [lsearch -all -inline -index 3 -subindices $words 1]} {
        set roles [covRoles $words $ctx]
    }
    set k -1
    foreach w $words {
        incr k
        lassign $w kind a b
        if {$kind ne "brace"} {
            covTry covSubst $a $b $last 0
            continue
        }
        if {![dict exists $roles $k]} continue
        switch -- [dict get $roles $k] {
            script { covTry covScript $a $b $last }
            oo - itcl { covTry covScript $a $b $last [dict get $roles $k] }
            expr { covTry covSubst $a $b $last 1 }
            switch { covTry covSwitch $a $b $last }
            lambda { covTry covLambda $a $b $last }
        }
    }
}

# Marks the commands in the [substitutions] of the text at a..b, a word or
# (expr 1) an expression, where braces and quotes delimit strings.
proc ::tcldbg::covSubst {a b last expr} {
    variable covText
    set i $a
    while {$i <= $b && [regexp -indices -start $i {[\\\[\{]} $covText m]} {
        set i [lindex $m 0]
        if {$i > $b} break
        switch -- [string index $covText $i] {
            \\ { incr i }
            \[ {
                set e [covBracket $i]
                covTry covScript [expr {$i + 1}] [expr {$e - 1}] $last
                set i $e
            }
            \{ {
                if {[string index $covText $i-1] eq "\$"} {
                    set i [covDollar [expr {$i - 1}]]
                } elseif {$expr} {
                    set i [covBrace $i]
                }
            }
        }
        incr i
    }
}

# The elements of the list at a..b, as the words of covCommand.
proc ::tcldbg::covList {a b} {
    variable covText
    set out {}
    set i $a
    while 1 {
        if {[regexp -indices -start $i {\A\s+} $covText m]} {
            set i [expr {[lindex $m 1] + 1}]
        }
        if {$i > $b} {
            return $out
        }
        switch -- [string index $covText $i] {
            \{ {
                set e [covBrace $i]
                lappend out [list brace [expr {$i + 1}] [expr {$e - 1}] 0]
            }
            \" {
                if {![regexp -indices -start $i {\A"(?:[^\\"]|\\.)*"} $covText m]} covSyntax
                set e [lindex $m 1]
                lappend out [list quote [expr {$i + 1}] [expr {$e - 1}] 0]
            }
            default {
                regexp -indices -start $i {\A(?:[^\\\s]|\\.)+} $covText m
                set e [expr {min([lindex $m 1], $b)}]
                lappend out [list bare $i $e 0]
            }
        }
        set i [expr {$e + 1}]
    }
}

# The {pattern body ...} word of `switch`. (A body `-` is the next one.)
proc ::tcldbg::covSwitch {a b last} {
    foreach {pattern body} [covList $a $b] {
        if {[lindex $body 0] eq "brace" && [covWord $body] ne "-"} {
            covTry covScript [lindex $body 1] [lindex $body 2] $last
        }
    }
}

# The {params body ?namespace?} word of `apply`.
proc ::tcldbg::covLambda {a b last} {
    set body [lindex [covList $a $b] 1]
    if {[lindex $body 0] eq "brace"} {
        covTry covScript [lindex $body 1] [lindex $body 2] $last
    }
}

# What the words of a command are: a dict {<index> script|expr|oo|itcl|switch|
# lambda}. The number of words is checked: `method foo {args}` is a
# declaration for Itcl, not a body.
proc ::tcldbg::covRoles {words ctx} {
    variable covItcl
    variable covTest
    variable covProcs
    variable covHidden
    set len [llength $words]
    if {$len < 2 || [lindex $words 0 0] ne "bare"} {
        return {}
    }
    set last [expr {$len - 1}]
    set w0 [covWord [lindex $words 0]]
    set name [regsub {^::+} $w0 {}]
    if {[string match *::* $name] && $name ni {oo::class oo::define oo::objdefine itcl::class itcl::body tcltest::test}} {
        set name [namespace tail $name]
        if {![info exists covProcs($name)] || $covProcs($name) < 0} {
            return {}
        }
    }
    if {$ctx ne ""} {
        set roles [covMember $words $ctx]
        if {[llength $roles]} {
            return $roles
        }
    }
    if {$name in $covHidden} {
        return {}
    }
    if {[info exists covProcs($name)]} {
        if {$covProcs($name) < 0} {
            return {}
        }
        return [list $covProcs($name) script]
    }
    set w1 [covWord [lindex $words 1]]
    switch -- $name {
        proc {
            if {$len == 4} {
                return {3 script}
            }
        }
        if {
            set roles {1 expr}
            set i 2
            while {$i < $len} {
                if {[covWord [lindex $words $i]] eq "then"} {
                    incr i
                }
                lappend roles $i script
                incr i
                switch -- [covWord [lindex $words $i]] {
                    elseif {
                        lappend roles [expr {$i + 1}] expr
                        incr i 2
                    }
                    else { incr i }
                    default { break }
                }
            }
            return $roles
        }
        expr {
            if {$len == 2} {
                return {1 expr}
            }
        }
        while {
            if {$len == 3} {
                return {1 expr 2 script}
            }
        }
        for {
            if {$len == 5} {
                return {1 script 2 expr 3 script 4 script}
            }
        }
        foreach - lmap {
            if {$len >= 4 && $len % 2 == 0} {
                return [list $last script]
            }
        }
        time - timerate - catch {
            return {1 script}
        }
        eval {
            if {$len == 2} {
                return {1 script}
            }
        }
        uplevel {
            if {$len == 2 || ($len == 3 && [regexp {^(#?\d+|\$\w+)$} $w1])} {
                return [list $last script]
            }
        }
        apply {
            return {1 lambda}
        }
        try {
            set roles {1 script}
            for {set i 2} {$i < $len} {incr i} {
                switch -- [covWord [lindex $words $i]] {
                    on - trap {
                        incr i 3
                        # (A body `-` is the one of the next handler.)
                        if {$i < $len && [covWord [lindex $words $i]] ne "-"} {
                            lappend roles $i script
                        }
                    }
                    finally {
                        lappend roles [incr i] script
                    }
                }
            }
            return $roles
        }
        switch {
            set i 1
            while {$i < $len && [string match -* [set opt [covWord [lindex $words $i]]]]} {
                incr i
                if {$opt eq "--"} break
                if {$opt in {-matchvar -indexvar}} {
                    incr i
                }
            }
            incr i
            if {$i == $last} {
                return [list $i switch]
            }
            set roles {}
            for {incr i} {$i < $len} {incr i 2} {
                if {[covWord [lindex $words $i]] ne "-"} {
                    lappend roles $i script
                }
            }
            return $roles
        }
        namespace {
            if {$len == 4 && $w1 eq "eval"} {
                return {3 script}
            }
        }
        dict {
            if {($w1 in {for map} && $len == 5) || ($w1 in {with update} && $len >= 4)} {
                return [list $last script]
            }
        }
        oo::class {
            if {$len == 4 && $w1 eq "create"} {
                return {3 oo}
            }
        }
        oo::define - oo::objdefine {
            if {$len == 3} {
                return {2 oo}
            }
            set roles {}
            foreach {i role} [covMember [lrange $words 2 end] oo] {
                lappend roles [expr {$i + 2}] $role
            }
            return $roles
        }
        itcl::class - class {
            if {$len == 3 && ($name ne "class" || $covItcl)} {
                return {2 itcl}
            }
        }
        itcl::body - body {
            if {$len == 4 && ($name ne "body" || $covItcl) && ![string match @* [covWord [lindex $words 3]]]} {
                return {3 script}
            }
        }
        tcltest::test - test {
            if {$name eq "test" && !$covTest} {
                return {}
            }
            if {$len > 4 && [string match -* [covWord [lindex $words 3]]]} {
                set roles {}
                for {set i 3} {$i < $last} {incr i 2} {
                    if {[covWord [lindex $words $i]] in {-setup -body -cleanup}} {
                        lappend roles [expr {$i + 1}] script
                    }
                }
                return $roles
            }
            if {$len in {5 6}} {
                return [list [expr {$len - 2}] script]
            }
        }
        default {
            # SQLite: `db eval SQL ?array? script`, `db transaction ?type? script`.
            if {($w1 eq "eval" && $len in {4 5}
                    && [regexp -nocase {^\s*(select|with|pragma|insert|update|delete|replace)\M} [covWord [lindex $words 2]]])
                    || ($w1 eq "transaction" && $len in {3 4})} {
                return [list $last script]
            }
        }
    }
    return {}
}

# covRoles for a command of a class definition (ctx: oo / itcl).
proc ::tcldbg::covMember {words ctx} {
    set shift 0
    set prefixes [expr {$ctx eq "oo" ? {self private} : {public protected private}}]
    while {[covWord [lindex $words $shift]] in $prefixes} {
        incr shift
    }
    set len [expr {[llength $words] - $shift}]
    if {$shift && $len == 1} {
        return [list $shift $ctx]
    }
    set last [expr {[llength $words] - 1}]
    switch -- [covWord [lindex $words $shift]] {
        method {
            set ok [expr {$len == 4 || ($len == 5 && $ctx eq "oo")}]
        }
        proc {
            set ok [expr {$len == 4 && $ctx eq "itcl"}]
        }
        constructor {
            set ok [expr {$len == 3 || ($len == 4 && $ctx eq "itcl")}]
        }
        destructor {
            set ok [expr {$len == 2}]
        }
        default {
            set ok 0
        }
    }
    # (Itcl: a body `@name` is a C function.)
    if {!$ok || [string match @* [covWord [lindex $words $last]]]} {
        return {}
    }
    return [list $last script]
}
