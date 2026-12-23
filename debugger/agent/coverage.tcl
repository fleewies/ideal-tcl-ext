# Tcl/Tk debug agent: code coverage.
#
# Part of debugger/agent.tcl, which sources the files of debugger/agent/ in
# order (see "Modules" there) into the ::tcldbg namespace.
# Specification: docs/specs/coverage.md

# ---------------------------------------------------------------- Coverage
#
# Off unless the adapter sent `coverage <file>` (see requests.tcl): then the
# program runs without stops, under one `enterstep` trace that records the
# line of every command of the user's files. When the program ends the lines
# that ran, and the lines that could run (found by reading the files), are
# written to <file> as JSON.

namespace eval ::tcldbg {
    # Output file of the coverage run, "" when off.
    variable covFile {}
    # covHit(<fileKey>,<line>) -> 1; covPath(<fileKey>) -> file name.
    variable covHit
    array set covHit {}
    variable covPath
    array set covPath {}
    variable covLastFile {}
    variable covLastKey {}
    # covRel(<class> <method> <line in the body>) -> 1, see covOther.
    variable covRel
    array set covRel {}
    # covDefs(<class> <method>) -> list of {file line of the opening brace of the body}.
    variable covDefs
    array set covDefs {}
}

proc ::tcldbg::covArmer {} {
    yield
}

# Starts recording (once the program is about to run).
proc ::tcldbg::covStart {} {
    trace add execution ::tcldbg::covArmer enterstep ::tcldbg::covStep
    coroutine ::tcldbg::covCo ::tcldbg::covArmer
}

# Same frame shape as ::tcldbg::step (see calibrate): the traced command is
# frameOff(0) frames below this one.
proc ::tcldbg::covStep {cmd op} {
    set off $::tcldbg::frameOff(0)
    set d [info frame $off]
    if {![dict exists $d file]} {
        # (The body of the `if` is one frame deeper than the `info frame` above.)
        set n [info frame]
        covOther $d [expr {$n - 1 + $off}]
        return
    }
    covNote [dict get $d file] [dict get $d line]
}

proc ::tcldbg::covNote {file line} {
    if {$file ne $::tcldbg::covLastFile} {
        set ::tcldbg::covLastFile $file
        set key [keyOf $file]
        set ::tcldbg::covLastKey $key
        if {$key ne "" && ![info exists ::tcldbg::covPath($key)]} {
            set ::tcldbg::covPath($key) [file normalize $file]
        }
    }
    if {$::tcldbg::covLastKey ne ""} {
        set ::tcldbg::covHit($::tcldbg::covLastKey,$line) 1
    }
}

# Commands of frames without a file:
# - a script that a command runs (the body of `dict for`, `time`...): Tcl
#   gives its line in that script, resolveFrame finds the file (stepping.tcl);
# - the body of a TclOO constructor / destructor or of an itcl method: its
#   line counts from the line of the opening brace of the body. The class and
#   method are kept, and covWrite finds the body in the files it reads.
proc ::tcldbg::covOther {d i} {
    switch -- [dict get $d type] {
        eval {
            if {[dict exists $d proc] && [dict exists $d level]
                    && [string match ::tcldbg::* [dict get $d proc]]} {
                return
            }
            set r [resolveFrame $i]
            if {[llength $r]} {
                covNote [lindex $r 0] [lindex $r 1]
            }
        }
        proc {
            if {[dict exists $d class] && [dict exists $d method]} {
                set cls [dict get $d class]
                set name [dict get $d method]
            } elseif {![dict exists $d proc] && ![dict exists $d method] && [dict exists $d line]
                    && ![catch {uplevel #[expr {[info level] - 2}] {info class}} cls]} {
                # itcl 3: the frame names neither.
                set name [namespace tail [lindex [info level [expr {[info level] - 2}]] 0]]
            } else {
                return
            }
            set ::tcldbg::covRel([list [string trimleft $cls :] $name [dict get $d line]]) 1
        }
    }
}

# Writes the result and stops recording. Called when the program exits.
proc ::tcldbg::covWrite {} {
    variable covFile
    variable covHit
    variable covPath
    set out $covFile
    set covFile {}
    catch {trace remove execution ::tcldbg::covArmer enterstep ::tcldbg::covStep}
    catch {::tcldbg::covCo}
    if {$out eq ""} {
        return
    }
    variable covRel
    variable covDefs
    array set executed {}
    foreach name [array names covHit] {
        set i [string last , $name]
        lappend executed([string range $name 0 $i-1]) [string range $name $i+1 end]
    }
    # Read the files: executable lines, and where constructors, destructors
    # and itcl methods are defined.
    array set scan {}
    foreach key [array names executed] {
        array unset exec
        array set exec {}
        catch {
            set f [open $covPath($key) r]
            try {
                chan configure $f -encoding utf-8
                covScan [read $f] 1 exec {} $covPath($key)
            } finally {
                close $f
            }
        }
        set scan($key) [array get exec]
    }
    foreach rel [array names covRel] {
        lassign $rel cls name line
        set def "$cls $name"
        if {[info exists covDefs($def)]} {
            lassign [lindex $covDefs($def) 0] file start body
            set key [fileKey $file]
            if {[info exists scan($key)]} {
                lappend executed($key) [expr {$start + $line - 1 - [covBodyShift $cls $name $body]}]
            }
        }
    }
    set files {}
    foreach key [lsort [array names executed]] {
        array unset exec
        array set exec $scan($key)
        foreach n $executed($key) {
            set exec($n) 1
        }
        set lines [lsort -integer -unique $executed($key)]
        set all [lsort -integer [array names exec]]
        lappend files [jstr [covName $covPath($key)]] [jobj executed r [jarr $lines] executable r [jarr $all]]
    }
    set items {}
    foreach {p v} $files {
        lappend items "$p:$v"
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

# Lines that itcl 4 adds before the body of a constructor (its frame counts
# its lines from the start of the generated body): the line of the user's
# body in the body that the class holds, minus one.
proc ::tcldbg::covBodyShift {cls name body} {
    if {$name ni {<constructor> constructor} || [catch {lindex [info class definition ::$cls constructor] 1} gen]} {
        return 0
    }
    set at [string first $body $gen]
    if {$at <= 0} {
        return 0
    }
    return [regexp -all \n [string range $gen 0 $at-1]]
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

# ---------------------------------------------------------------- Executable lines
#
# covScan marks (in the array `outVar`) the lines where a command of `text`
# starts, `first` being the line number of its first line, and does the same
# for the bodies of the commands that run a script (covBodies).

proc ::tcldbg::covScan {text first outVar {ctx {}} {file {}}} {
    upvar 1 $outVar out
    set buf {}
    set start $first
    set n $first
    foreach l [split $text \n] {
        if {$buf eq ""} {
            set start $n
            if {[regexp {^\s*(#|$)} $l]} {
                incr n
                continue
            }
            set buf $l
        } else {
            append buf \n $l
        }
        incr n
        if {![info complete $buf\n] || [regexp {(^|[^\\])(\\\\)*\\$} $buf]} {
            continue
        }
        set cmd $buf
        set buf {}
        set out($start) 1
        covBodies $cmd $start out $ctx $file
    }
}

# Words of a command: list of {kind first last}, kind brace / quote / bare;
# first..last (inclusive) is the text without the braces or quotes.
proc ::tcldbg::covWords {cmd} {
    set words {}
    set n [string length $cmd]
    set i 0
    while {$i < $n} {
        set c [string index $cmd $i]
        if {[string is space $c] || $c eq ";"} {
            incr i
            continue
        }
        if {$c eq "\\" && [string index $cmd $i+1] eq "\n"} {
            incr i 2
            continue
        }
        if {$c eq "\{"} {
            set depth 1
            set j [expr {$i + 1}]
            while {$j < $n && $depth > 0} {
                switch -- [string index $cmd $j] {
                    \\ { incr j }
                    \{ { incr depth }
                    \} { incr depth -1 }
                }
                incr j
            }
            lappend words [list brace [expr {$i + 1}] [expr {$j - 2}]]
            set i $j
        } elseif {$c eq "\""} {
            set j [expr {$i + 1}]
            while {$j < $n && [string index $cmd $j] ne "\""} {
                if {[string index $cmd $j] eq "\\"} {
                    incr j
                }
                incr j
            }
            lappend words [list quote [expr {$i + 1}] [expr {$j - 1}]]
            set i [expr {$j + 1}]
        } else {
            set j $i
            set depth 0
            while {$j < $n} {
                set c [string index $cmd $j]
                if {$c eq "\\"} {
                    incr j
                } elseif {$c eq "\["} {
                    incr depth
                } elseif {$c eq "\]"} {
                    incr depth -1
                } elseif {$depth <= 0 && ([string is space $c] || $c eq ";")} {
                    break
                }
                incr j
            }
            lappend words [list bare $i [expr {$j - 1}]]
            set i $j
        }
    }
    return $words
}

# Scans word `i` of a command as a script when it is braced.
proc ::tcldbg::covBody {cmd start words i outVar ctx file {def {}}} {
    upvar 1 $outVar out
    if {$i < 0 || $i >= [llength $words]} {
        return
    }
    lassign [lindex $words $i] kind a b
    if {$kind ne "brace"} {
        return
    }
    set line [expr {$start + [regexp -all \n [string range $cmd 0 $a-1]]}]
    if {$file ne ""} {
        foreach d $def {
            lappend ::tcldbg::covDefs($d) [list $file $line [string range $cmd $a $b]]
        }
    }
    covScan [string range $cmd $a $b] $line out $ctx $file
}

# Scans the commands in the [substitutions] of the bare and quoted words.
proc ::tcldbg::covSubsts {cmd start words outVar ctx file} {
    upvar 1 $outVar out
    foreach w $words {
        lassign $w kind a b
        if {$kind eq "brace" || [string first \[ [string range $cmd $a $b]] < 0} continue
        set depth 0
        set braces 0
        set from -1
        for {set j $a} {$j <= $b} {incr j} {
            set c [string index $cmd $j]
            if {$c eq "\\"} {
                incr j
            } elseif {$depth > 0 && $c eq "\{"} {
                incr braces
            } elseif {$depth > 0 && $c eq "\}" && $braces > 0} {
                incr braces -1
            } elseif {$braces == 0 && $c eq "\["} {
                if {$depth == 0} {
                    set from [expr {$j + 1}]
                }
                incr depth
            } elseif {$braces == 0 && $c eq "\]" && $depth > 0} {
                incr depth -1
                if {$depth == 0} {
                    set line [expr {$start + [regexp -all \n [string range $cmd 0 $from-1]]}]
                    covScan [string range $cmd $from $j-1] $line out $ctx $file
                }
            }
        }
    }
}

proc ::tcldbg::covBodies {cmd start outVar ctx file} {
    upvar 1 $outVar out
    set words [covWords $cmd]
    covSubsts $cmd $start $words out $ctx $file
    set len [llength $words]
    if {$len < 2} {
        return
    }
    set text [lmap w $words {covText $cmd $w}]
    set w0 [string trimleft [lindex $text 0] :]
    set last [expr {$len - 1}]
    set B [list covBody $cmd $start $words]
    switch -- $w0 {
        proc {
            {*}$B $last out $ctx $file
        }
        method {
            {*}$B $last out $ctx $file [expr {$ctx ne "" ? [list "$ctx [lindex $text 1]"] : {}}]
        }
        constructor - destructor {
            {*}$B $last out $ctx $file [expr {$ctx ne "" ? [list "$ctx <$w0>" "$ctx $w0"] : {}}]
        }
        if {
            set i 2
            while {$i < $len} {
                if {[lindex $text $i] eq "then"} {
                    incr i
                }
                {*}$B $i out $ctx $file
                incr i
                if {$i >= $len} break
                switch -- [lindex $text $i] {
                    elseif { incr i 2 }
                    else { incr i }
                    default { break }
                }
            }
        }
        while {
            {*}$B 2 out $ctx $file
        }
        time - catch {
            {*}$B 1 out $ctx $file
        }
        foreach - lmap {
            {*}$B $last out $ctx $file
        }
        for {
            foreach i {1 3 4} {
                {*}$B $i out $ctx $file
            }
        }
        try {
            {*}$B 1 out $ctx $file
            for {set i 2} {$i < $len} {incr i} {
                switch -- [lindex $text $i] {
                    on - trap { {*}$B [expr {$i + 3}] out $ctx $file; incr i 3 }
                    finally { {*}$B [expr {$i + 1}] out $ctx $file; incr i }
                }
            }
        }
        switch {
            covSwitch $cmd $start $words $text out $ctx $file
        }
        namespace {
            if {[lindex $text 1] eq "eval"} {
                {*}$B $last out $ctx $file
            }
        }
        dict {
            if {[lindex $text 1] in {for map with}} {
                {*}$B $last out $ctx $file
            }
        }
        oo::class - itcl::class - class {
            if {$w0 ne "oo::class" || [lindex $text 1] eq "create"} {
                {*}$B $last out [string trimleft [lindex $text [expr {$len - 2}]] :] $file
            }
        }
        oo::define {
            set cls [string trimleft [lindex $text 1] :]
            switch -- [lindex $text 2] {
                method {
                    {*}$B $last out $ctx $file [list "$cls [lindex $text 3]"]
                }
                constructor - destructor {
                    {*}$B $last out $ctx $file [list "$cls <[lindex $text 2]>" "$cls [lindex $text 2]"]
                }
                default {
                    {*}$B $last out $cls $file
                }
            }
        }
        itcl::body {
            set full [string trimleft [lindex $text 1] :]
            set cls [namespace qualifiers $full]
            {*}$B $last out $cls $file [list "$cls [namespace tail $full]"]
        }
    }
}

proc ::tcldbg::covText {cmd w} {
    lassign $w - a b
    return [string range $cmd $a $b]
}

# switch ?options? string {pattern body ...}  or  string pattern body ...
proc ::tcldbg::covSwitch {cmd start words text outVar ctx file} {
    upvar 1 $outVar out
    set len [llength $words]
    set i 1
    while {$i < $len && [string match -* [lindex $text $i]]} {
        incr i
        if {[lindex $text $i-1] eq "--"} break
    }
    incr i
    if {$i >= $len} return
    if {$len - $i == 1} {
        lassign [lindex $words $i] kind a b
        if {$kind ne "brace"} return
        # The pairs are the words of the braced list.
        set inner [string range $cmd $a $b]
        set iw [covWords $inner]
        set base [expr {$start + [regexp -all \n [string range $cmd 0 $a-1]]}]
        for {set k 1} {$k < [llength $iw]} {incr k 2} {
            covBody $inner $base $iw $k out $ctx $file
        }
        return
    }
    for {set k [expr {$i + 1}]} {$k < $len} {incr k 2} {
        covBody $cmd $start $words $k out $ctx $file
    }
}
