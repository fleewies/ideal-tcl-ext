# Tcl/Tk debug agent: errors and exception breakpoints.
#
# Part of debugger/agent.tcl, which sources the files of debugger/agent/ in
# order (see "Modules" there) into the ::tcldbg namespace.

# ---------------------------------------------------------------- Errors
#
# Stopping on errors: a write trace on ::errorInfo. Tcl writes errorInfo
# when an error starts, while the frame of the proc that raised it still
# exists (its variables can be read), then again at each level the error
# goes through. The first write with a command text ("while executing" /
# "invoked from within") at a level whose code is known decides:
#
# - raised: stop on every error that reaches a proc or top-level code of
#   the program (errors caught inside the Tcl library are not shown);
# - uncaught: stop only when nothing will catch the error: no enclosing
#   `catch` or `try ... on error` / `trap` around the running command at
#   any level (found by reading the source, since compiled `catch` leaves
#   no frame), and, in an event handler, no `bgerror` handler of the program.
#
# Later writes for the same error (each starts with the previous text) are
# skipped once the program stopped on it.

proc ::tcldbg::setErrorFilters {filters} {
    variable errFilters
    set errFilters {}
    foreach f $filters {
        if {$f in {uncaught raised}} {
            lappend errFilters $f
        }
    }
    trace remove variable ::errorInfo {write unset} ::tcldbg::onErrorInfo
    if {[interp bgerror {}] eq "::tcldbg::bgerror"} {
        interp bgerror {} ::tcl::Bgerror
    }
    if {[llength $errFilters]} {
        trace add variable ::errorInfo {write unset} ::tcldbg::onErrorInfo
        if {[interp bgerror {}] eq "::tcl::Bgerror"} {
            interp bgerror {} ::tcldbg::bgerror
        }
        warmErrors
    }
    return [jarr [lmap f $errFilters {jstr $f}]]
}

proc ::tcldbg::linesOf {key file} {
    variable fileLines
    if {![info exists fileLines($key)]} {
        set fileLines($key) {}
        catch {
            set f [openSource $file]
            try {
                set fileLines($key) [split [read $f] \n]
            } finally {
                close $f
            }
        }
    }
    return $fileLines($key)
}

# Line ranges {first last} (1-based) of the top-level commands of a file.
proc ::tcldbg::chunksOf {key file} {
    variable chunks
    if {[info exists chunks($key)]} {
        return $chunks($key)
    }
    set out {}
    set buf {}
    set n 0
    foreach l [linesOf $key $file] {
        incr n
        if {$buf eq ""} {
            set start $n
            set buf $l
        } else {
            append buf \n $l
        }
        if {[info complete $buf\n] && ![regexp {(^|[^\\])(\\\\)*\\$} $buf]} {
            lappend out [list $start $n]
            set buf {}
        }
    }
    if {$buf ne ""} {
        lappend out [list $start $n]
    }
    set chunks($key) $out
    return $out
}

# Index of the character that closes the word, brace, quote or bracket
# starting at index i of s.
proc ::tcldbg::closeBrace {s i} {
    set n [string length $s]
    set d 0
    for {set j $i} {$j < $n} {incr j} {
        switch -- [string index $s $j] {
            \\ { incr j }
            \{ { incr d }
            \} { if {[incr d -1] == 0} { return $j } }
        }
    }
    return [expr {$n - 1}]
}

proc ::tcldbg::closeBracket {s i} {
    set n [string length $s]
    set d 0
    for {set j $i} {$j < $n} {incr j} {
        switch -- [string index $s $j] {
            \\ { incr j }
            \{ { set j [closeBrace $s $j] }
            \" { set j [closeQuote $s $j] }
            \[ { incr d }
            \] { if {[incr d -1] == 0} { return $j } }
        }
    }
    return [expr {$n - 1}]
}

proc ::tcldbg::closeQuote {s i} {
    set n [string length $s]
    for {set j [expr {$i + 1}]} {$j < $n} {incr j} {
        switch -- [string index $s $j] {
            \\ { incr j }
            \[ { set j [closeBracket $s $j] }
            \" { return $j }
        }
    }
    return [expr {$n - 1}]
}

proc ::tcldbg::closeBare {s i} {
    set n [string length $s]
    for {set j $i} {$j < $n} {incr j} {
        set c [string index $s $j]
        if {$c in {" " "\t" "\n" "\r" ";"}} {
            return [expr {$j - 1}]
        }
        switch -- $c {
            \\ { incr j }
            \[ { set j [closeBracket $s $j] }
        }
    }
    return [expr {$n - 1}]
}

# 1 when index pos of script s is in the body of a `catch`, or of a `try`
# that has an `on` or `trap` handler, at any depth.
proc ::tcldbg::protectedIn {s pos} {
    set n [string length $s]
    set i 0
    while {$i < $n && $i <= $pos} {
        set c [string index $s $i]
        if {[string is space $c] || $c eq ";"} {
            incr i
            continue
        }
        if {$c eq "#"} {
            # Comment: up to the end of the line (a final \ continues it).
            while {$i < $n && [string index $s $i] ne "\n"} {
                if {[string index $s $i] eq "\\"} {
                    incr i
                }
                incr i
            }
            continue
        }
        # One command: its words {start end}.
        set words {}
        while {$i < $n} {
            set c [string index $s $i]
            if {$c in {" " "\t" "\r"}} {
                incr i
                continue
            }
            if {$c eq "\\" && [string index $s $i+1] eq "\n"} {
                incr i 2
                continue
            }
            if {$c in {"\n" ";"}} {
                break
            }
            set start $i
            if {[string range $s $i $i+2] eq "\{*\}" && ![string is space [string index $s $i+3]]} {
                incr i 3
                set c [string index $s $i]
            }
            switch -- $c {
                \{ { set end [closeBrace $s $i] }
                \" { set end [closeQuote $s $i] }
                default { set end [closeBare $s $i] }
            }
            lappend words [list $start $end]
            set i [expr {$end + 1}]
        }
        if {![llength $words] || $pos > [lindex $words end 1]} {
            continue
        }
        if {$pos < [lindex $words 0 0]} {
            return 0
        }
        set name [string trim [string range $s {*}[lindex $words 0]] "{}"]
        set name [string trimleft $name :]
        if {[llength $words] > 1} {
            lassign [lindex $words 1] b0 b1
            if {$pos >= $b0 && $pos <= $b1} {
                if {$name eq "catch"} {
                    return 1
                }
                if {$name eq "try"} {
                    foreach w [lrange $words 2 end] {
                        if {[string range $s {*}$w] in {on trap}} {
                            return 1
                        }
                    }
                }
            }
        }
        foreach w $words {
            lassign $w b0 b1
            if {$pos < $b0 || $pos > $b1} {
                continue
            }
            set c [string index $s $b0]
            if {$c eq "\{"} {
                return [protectedIn [string range $s $b0+1 $b1-1] [expr {$pos - $b0 - 1}]]
            }
            # Command substitutions in a quoted or bare word.
            for {set j $b0} {$j <= $b1} {incr j} {
                switch -- [string index $s $j] {
                    \\ { incr j }
                    \[ {
                        set e [closeBracket $s $j]
                        if {$pos > $j && $pos < $e} {
                            return [protectedIn [string range $s $j+1 $e-1] [expr {$pos - $j - 1}]]
                        }
                        set j $e
                    }
                }
            }
            return 0
        }
        return 0
    }
    return 0
}

# 1 when the command `cmd` running at `line` of a file is in the body of a
# `catch` / `try` (see protectedIn).
proc ::tcldbg::caughtAt {key file line cmd} {
    variable caught
    set id $key,$line,$cmd
    if {[info exists caught($id)]} {
        return $caught($id)
    }
    set result 0
    set lines [linesOf $key $file]
    foreach r [chunksOf $key $file] {
        lassign $r first last
        if {$line < $first || $line > $last} {
            continue
        }
        set text [join [lrange $lines $first-1 $last-1] \n]
        # Offset of the command in the chunk.
        set off 0
        foreach l [lrange $lines $first-1 $line-2] {
            incr off [expr {[string length $l] + 1}]
        }
        set lineText [lindex $lines $line-1]
        set i [string first [lindex [split $cmd \n] 0] $lineText]
        if {$i < 0} {
            regexp -indices {^\s*} $lineText ws
            set i [expr {[lindex $ws 1] + 1}]
        }
        set result [protectedIn $text [expr {$off + $i}]]
        break
    }
    set caught($id) $result
    return $result
}

# Background error handler while ::errorInfo has a trace: does what Tcl's
# default handler does. (With any write trace on ::errorInfo, the default
# handler prints the "invalid command name bgerror" error instead of the
# program's error when there is no bgerror command.)
proc ::tcldbg::bgerror {msg opts} {
    set ::errorCode [dict get $opts -errorcode]
    set ::errorInfo [dict get $opts -errorinfo]
    if {[dict get $opts -code] != 1} {
        set msg "command returned bad code: [dict get $opts -code]"
    }
    if {[catch {uplevel #0 [list bgerror $msg]} err]} {
        if {[info commands ::bgerror] eq ""} {
            puts stderr [dict get $opts -errorinfo]
        } else {
            puts stderr "bgerror failed to handle background error.\n    Original error: $msg\n    Error in bgerror: $err"
        }
    }
}

# 1 when the program handles background errors itself.
proc ::tcldbg::ownBgerror {} {
    if {[interp bgerror {}] ni {::tcl::Bgerror ::tcldbg::bgerror}} {
        return 1
    }
    return [info exists ::tcldbg::procAt(::bgerror)]
}

# Text of the last command in an errorInfo ("while executing" / "invoked
# from within"), without Tcl's "..." for long commands; "" when none.
proc ::tcldbg::lastCommand {info} {
    set i -1
    foreach marker [list "\n    while executing\n\"" "\n    invoked from within\n\""] {
        set j [string last $marker $info]
        if {$j > $i} {
            set i $j
            set len [string length $marker]
        }
    }
    if {$i < 0} {
        return {}
    }
    set rest [string range $info $i+$len end]
    set e [string first "\"\n" $rest]
    if {$e < 0} {
        set e [expr {[string length $rest] - 1}]
        if {[string index $rest $e] ne "\""} {
            return {}
        }
    }
    set cmd [string range $rest 0 $e-1]
    if {[string length $cmd] >= 150 && [string match *... $cmd]} {
        set cmd [string range $cmd 0 end-3]
    }
    return [string trimright $cmd]
}

# Line of `cmd` in lines first..last of a file (first when not found).
proc ::tcldbg::lineIn {lines first last cmd} {
    set text [join [lrange $lines $first-1 $last-1] \n]
    set i [string first $cmd $text]
    if {$i < 0} {
        return $first
    }
    return [expr {$first + [regexp -all \n [string range $text 0 $i]]}]
}

# While the agent checks an error, the global trace still sees its commands
# (a variable trace runs under the execution traces): busy makes step return
# at once for them, the check would otherwise cost milliseconds per error.
proc ::tcldbg::onErrorInfo {n1 n2 op} {
    variable busy
    if {$busy} {
        return
    }
    set busy 1
    try {
        checkError $n1 $n2 $op
    } finally {
        set busy 0
    }
}

proc ::tcldbg::checkError {n1 n2 op} {
    if {$op eq "warm"} {
        return
    }
    if {$op eq "unset"} {
        # Unsetting a variable removes its traces.
        trace add variable ::errorInfo {write unset} ::tcldbg::onErrorInfo
        return
    }
    variable stopped
    variable exiting
    variable resume
    variable errStopped
    if {$stopped || $exiting || $resume eq ""} {
        return
    }
    set info $::errorInfo
    if {$errStopped ne "" && [string first $errStopped $info] == 0} {
        # The error the program stopped on, going up the stack.
        set errStopped $info
        return
    }
    set errStopped {}
    # Fast exit for errors in library code (often raised and caught there,
    # many times): the innermost frame below this callback is not the
    # program's. If the error leaves the library, Tcl writes errorInfo again
    # in the frame of the program's caller.
    set top [info frame]
    while {$top > 0} {
        set d [dict merge {cmd {}} [info frame $top]]
        incr top -1
        if {[dict get $d type] eq "eval" && [string match {::tcldbg::onErrorInfo *} [dict get $d cmd]]} {
            break
        }
    }
    set d [dict merge {cmd {}} [info frame $top]]
    if {[dict get $d type] eq "eval" && [string match {::tcldbg::libReturn *} [dict get $d cmd]]} {
        # Tcl writes errorInfo for the `leave` trace of a library call that
        # fails while stepping over it (see skipLibrary): the error is in
        # the frame below.
        incr top -1
        set d [dict merge {cmd {}} [info frame $top]]
    }
    if {[dict exists $d file] && [keyOf [dict get $d file]] eq ""} {
        return
    }
    if {[regexp {\n    \(procedure "[^\n]*" line \d+\)$} $info]} {
        # Between the end of a proc and the command that called it (the
        # `leave` trace above): wait for the command.
        return
    }
    set cmd [lastCommand $info]
    if {$cmd eq ""} {
        # Not yet known where the error is: wait for the next update.
        return
    }
    if {[string match "bgerror *" $cmd] && [string match {invalid command name "bgerror"*} $info]} {
        # Tcl reporting a background error without a bgerror command.
        return
    }
    # (Called by onErrorInfo, called by Tcl in the frame of the error.)
    set lvl [expr {[info level] - 2}]
    # Where the error is: in a proc of the program, or in top-level code.
    set loc {}
    set sourced [sourcedFile $d $cmd]
    if {$sourced ne ""} {
        set key [keyOf $sourced]
        if {$key eq ""} {
            return
        }
        lassign [placeInFile $key $sourced $cmd] line caught
        # (Reading the file changes the line Tcl reports, see below.)
        catch {return -code error -errorline [expr {max($line, 1)}] {}}
        if {$caught < 0} {
            # Code the file builds (eval, uplevel...), or the same command
            # caught at one place and not at another: if the error leaves
            # the file, the command that sources it reports it.
            return
        }
        set loc [list $key $sourced $line "(global)" $line]
    } elseif {$lvl > 0 && !([dict exists $d file] && [dict get $d type] eq "source"
            && [dict get $d file] eq [info script] && [info script] ne $::tcldbg::script
            && [dict exists $d level] && [info level] - [dict get $d level] == $lvl)} {
        set name [lindex [info level $lvl] 0]
        catch {set name [uplevel #[expr {$lvl - 1}] [list namespace which -command $name]]}
        if {![info exists ::tcldbg::procAt($name)]} {
            # Tcl library, TclOO method, apply...: decide in the caller.
            return
        }
        lassign $::tcldbg::procAt($name) key file first last
        # (Cached: a program may raise and catch the same error many times.)
        set id $name,$first,$cmd
        if {![info exists ::tcldbg::errLoc($id)]} {
            set lines [linesOf $key $file]
            set line [lineIn $lines $first $last $cmd]
            # Line of the error in the body, as Tcl counts it (errorLine).
            set bodyLine $first
            if {[llength [info procs $name]]} {
                set def [join [lrange $lines $first-1 $last-1] \n]
                set i [string last [info body $name] $def]
                if {$i >= 0} {
                    incr bodyLine [regexp -all \n [string range $def 0 $i-1]]
                }
            }
            set ::tcldbg::errLoc($id) [list $key $file $line $name [expr {$line - $bodyLine + 1}]]
        }
        set loc $::tcldbg::errLoc($id)
    } else {
        # (At level $lvl: a proc may run the `source` command.)
        set cur [info level]
        for {set i $top} {$i > 0} {incr i -1} {
            set d [dict merge {cmd {}} [info frame $i]]
            if {[dict get $d type] eq "proc" && ![dict exists $d file]
                    && ![dict exists $d class] && ![dict exists $d method]
                    && !([dict exists $d proc] && ([string match ::tcldbg::* [dict get $d proc]]
                        || [info exists ::tcldbg::procAt([dict get $d proc])]))} {
                # A proc of a compiled library runs the script (`uplevel
                # #0`, such as Itcl looking for its files): decide in the
                # caller.
                return
            }
            if {[dict get $d type] ne "source" || ![dict exists $d file]} {
                continue
            }
            if {[dict exists $d level] && $cur - [dict get $d level] != $lvl} {
                continue
            }
            set key [keyOf [dict get $d file]]
            if {$key eq ""} {
                continue
            }
            set first [dict get $d line]
            set last [expr {$first + [regexp -all \n [dict get $d cmd]]}]
            set line [lineIn [linesOf $key [dict get $d file]] $first $last $cmd]
            if {[string first $cmd [dict get $d cmd]] == 0} {
                # The top-level command itself: line in the file.
                set errLine $line
            } else {
                # In a script argument of a top-level command.
                set errLine [expr {$line - $first + 1}]
            }
            set loc [list $key [dict get $d file] $line "(global)" $errLine]
            break
        }
        if {![llength $loc]} {
            # A top-level command of a file: `source` adds the line of the
            # command when the error leaves the file.
            if {![regexp {\n    \(file "([^\n]*)" line (\d+)\)(\n    invoked from within\n"[^\n]*")?$} $info -> file line]} {
                return
            }
            if {$file ne $::tcldbg::script && [info script] eq $::tcldbg::script} {
                # A file that the main file sources: the main file may catch
                # its error, wait.
                return
            }
            # The file where the error started, when no proc is involved.
            if {[regexp {^(.*?)\n    \(file "([^\n]*)" line (\d+)\)} $info -> before from n]
                    && ![string match {*\n    (procedure *} $before] && [keyOf $from] ne ""} {
                set file $from
                set line $n
            }
            set key [keyOf $file]
            if {$key eq ""} {
                return
            }
            set loc [list $key $file $line "(global)" $line]
        }
    }
    set uncaught [uncaught $top $loc $cmd]
    if {$uncaught < 0} {
        # Raised by the agent's own code.
        return
    }
    variable errFilters
    if {!$uncaught && "raised" ni $errFilters} {
        return
    }
    lassign $loc key file line name errLine
    set stack [collectFrames $top $lvl]
    if {[llength $stack] && [dict get [lindex $stack 0] level] == $lvl} {
        set stack [lreplace $stack 0 0]
    }
    set stack [linsert $stack 0 [dict create level $lvl file $file line $line name $name]]
    # Message: errorInfo up to the first command text.
    set msg $info
    regexp {^(.*?)\n    (while executing|invoked from within)\n} $info -> msg
    set mode [expr {$uncaught ? "unhandled" : "always"}]
    set errStopped $info
    set text [expr {$uncaught ? "Uncaught error" : "Error"}]
    try {
        set ::tcldbg::stopDepth 0
        stopWith exception $stack description s "$text: $msg" text s $msg \
            errorCode s $::errorCode errorInfo s $info breakMode s $mode
    } finally {
        # Compiling a script (requests while stopped do) sets Tcl's errorLine
        # to 1, which Tcl still uses to report the error ("procedure ... line
        # N"): put back the line of the error. (Tcl restores the result,
        # errorInfo and errorCode after a variable trace, not errorLine.)
        catch {return -code error -errorline $errLine {}}
        warmErrors
    }
}

# File whose top-level code raised the error of `cmd`. Tcl compiles a sourced
# file as a whole: the frame of its commands is gone when errorInfo is
# written, and the innermost frame `d` is the `source` command that runs it.
# "" when the error is elsewhere: that `source` command itself failed, or the
# program's main file (checkError waits for the error to leave it).
proc ::tcldbg::sourcedFile {d cmd} {
    set text [dict get $d cmd]
    if {![regexp {^\s*(?:::)?source\s} $text] || [string first $cmd $text] == 0
            || [info script] eq $::tcldbg::script} {
        return {}
    }
    return [info script]
}

# {line caught} of the command `cmd` in the top-level code of a file: caught
# is 1 when the body of a `catch` / `try` holds it, 0 when none does, -1 when
# unknown (not in the text, or both at different places: the line is then the
# one that nothing protects).
proc ::tcldbg::placeInFile {key file cmd} {
    variable errPlace
    set id $key,$cmd
    if {[info exists errPlace($id)]} {
        return $errPlace($id)
    }
    set text \n[join [linesOf $key $file] \n]
    set procs [staticProcsOf $key $file]
    set at 0
    set known {}
    set line 0
    set from 0
    while {[set i [string first $cmd $text $from]] > 0} {
        incr line [regexp -all \n [string range $text $from $i-1]]
        set from $i
        # (Not the end of a longer word, nor a comment.)
        set ok [expr {![string is wordchar [string index $text $i-1]]
            && ![regexp {^\s*#} [string range $text [string last \n $text $i-1]+1 $i]]}]
        foreach r $procs {
            if {$line > [lindex $r 0] && $line <= [lindex $r 1]} {
                set ok 0
            }
        }
        if {$ok} {
            set c [caughtAt $key $file $line $cmd]
            if {!$at || (!$c && 0 ni $known)} {
                set at $line
            }
            if {$c ni $known} {
                lappend known $c
            }
        }
        incr line [string equal [string index $text $i] \n]
        incr from
    }
    set errPlace($id) [list $at [expr {[llength $known] == 1 ? [lindex $known 0] : -1}]]
    return $errPlace($id)
}

# Compiles the procs that onErrorInfo runs before deciding to stop. Tcl
# compiles a proc again after trace changes, and compiling sets errorLine to
# 1 (see onErrorInfo): this keeps the line Tcl reports for errors the
# debugger does not stop on.
proc ::tcldbg::warmErrors {} {
    variable errFilters
    if {![llength $errFilters]} {
        return
    }
    onErrorInfo {} {} warm
    lastCommand {}
    lineIn {} 1 1 {}
    protectedIn {} 0
    closeBrace "{}" 0
    closeBracket {[]} 0
    closeQuote {""} 0
    closeBare a 0
    ownBgerror
    caughtAt {} {} 0 {}
    sourcedFile {cmd {}} {}
    placeInFile {} {} x
    uncaught 0 {{} {} 0} {}
    collectFrames 0 0
}

# 1 when nothing catches the error, 0 when a catch / try / bgerror handler
# of the program does, -1 when the agent's own code raised it.
# top: [info frame] index of the innermost frame of the program; loc: the
# command that raised it {fileKey file line name}.
proc ::tcldbg::uncaught {top loc cmd} {
    variable agentKeys
    # Caught where it is raised (the common case, checked first: cheap).
    lassign $loc key file line
    if {[caughtAt $key $file $line $cmd]} {
        return 0
    }
    for {set i $top} {$i > 0} {incr i -1} {
        set d [dict merge {cmd {}} [info frame $i]]
        if {[dict get $d type] eq "eval" && [string match ::tcldbg::* [dict get $d cmd]]} {
            return -1
        }
        if {[dict exists $d proc] && [string match ::tcldbg::* [dict get $d proc]]
                && [dict get $d proc] ni {::tcldbg::main ::tcldbg::start}} {
            return -1
        }
    }
    for {set i $top} {$i > 0} {incr i -1} {
        set d [dict merge {cmd {}} [info frame $i]]
        set text [dict get $d cmd]
        # (No command here may raise an error, even caught: see warmErrors.)
        set w0 {}
        regexp {^\s*(?:::)?(\S+)} $text -> w0
        if {$w0 eq "catch"} {
            return 0
        }
        if {$w0 eq "try" && [regexp {\s(on|trap)\s} $text]} {
            return 0
        }
        if {$w0 in {vwait update tkwait}} {
            # Event handler: Tcl passes the error to the bgerror handler.
            return [expr {![ownBgerror]}]
        }
        if {[dict get $d type] eq "source" && [dict exists $d file]} {
            set f [dict get $d file]
            if {[dict exists $agentKeys [fileKey $f]]} {
                continue
            }
            if {[caughtAt [fileKey $f] $f [dict get $d line] $text]} {
                return 0
            }
        }
    }
    return 1
}
