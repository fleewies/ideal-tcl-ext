# Tcl/Tk debug agent: stepping and stops.
#
# Part of debugger/agent.tcl, which sources the files of debugger/agent/ in
# order (see "Modules" there) into the ::tcldbg namespace.

# ---------------------------------------------------------------- Stepping

# Collects the call stack of the traced command. `top` is the [info frame]
# index of the traced command; `lvl` its proc level.
proc ::tcldbg::collectFrames {top lvl} {
    set out {}
    set seen {}
    # `level` in [info frame] is relative to the level of this proc.
    set cur [info level]
    for {set i $top} {$i > 0} {incr i -1} {
        set d [dict merge {cmd {}} [info frame $i]]
        if {[dict get $d type] eq "source" && [dict exists $d file]} {
            set file [dict get $d file]
            set line [dict get $d line]
        } elseif {[dict get $d type] eq "proc" && ![dict exists $d proc]
                && [dict exists $d level] && [array size ::tcldbg::itclAt]
                && [llength [set r [itclFrame [expr {$cur - [dict get $d level]}] $d]]]} {
            # An itcl method (see itclFrame).
            lassign $r file line itclName
            set d [dict merge $d [list itclName $itclName]]
        } elseif {[dict get $d type] eq "proc" && [dict exists $d proc]
                && [info exists ::tcldbg::procAt([dict get $d proc])]} {
            # Body of a proc defined by a script without file (see onProc).
            lassign $::tcldbg::procAt([dict get $d proc]) - file start
            set line [expr {$start + [dict get $d line] - 1}]
        } elseif {[dict get $d type] eq "proc" && [llength [set r [methodAt $d]]]} {
            # A constructor, ... (see methodAt).
            lassign $r file line
        } elseif {[dict get $d type] eq "eval"
                && ([dict exists $d level] || $i == $top
                    || ([dict exists $d proc] && [dict get $d proc] eq "::tcldbg::main"))
                && [llength [set r [resolveFrame $i]]]} {
            # A command of a script argument (body of `db eval` ...), also
            # in top-level code (run by the agent's main with `uplevel #0`).
            lassign $r file line
        } else {
            continue
        }
        if {![dict exists $d level] && ([dict exists $d method]
                || ([dict exists $d proc] && ![string match ::tcldbg::* [dict get $d proc]]))} {
            # A script that a proc or method runs with `uplevel`: the stopped
            # command runs at the stopped level, in the proc of the first
            # frame below with a level; the frames of the proc that runs it
            # are not on the stack of levels seen from there.
            if {$i != $top} {
                continue
            }
            set d [dict remove $d proc method class]
            for {set j [expr {$i - 1}]} {$j > 0} {incr j -1} {
                set b [dict merge {cmd {}} [info frame $j]]
                if {[dict exists $b level]} {
                    if {[dict get $b level] == $cur - $lvl} {
                        set d [dict merge $d [dict filter $b key proc method class]]
                    }
                    break
                }
            }
            dict set d level [expr {$cur - $lvl}]
        }
        if {$::tcldbg::hotOn} {
            set file [realFile $file]
        }
        if {[isLibrary [fileKey $file]]} {
            continue
        }
        set abs [expr {[dict exists $d level] ? $cur - [dict get $d level] : 0}]
        if {$abs < 0 || $abs > $lvl || $abs in $seen} {
            continue
        }
        lappend seen $abs
        if {$abs == 0} {
            set name "(global)"
        } else {
            set name [lindex [info level $abs] 0]
            if {[dict exists $d itclName]} {
                set name [dict get $d itclName]
            } elseif {[dict exists $d proc]} {
                set name [dict get $d proc]
            } elseif {[dict exists $d method]} {
                # (A method of an object has no class.)
                set name "[dict get $d [expr {[dict exists $d class] ? "class" : "object"}]] [dict get $d method]"
            }
        }
        lappend out [dict create level $abs file $file line $line name $name]
    }
    return $out
}

# Returns 1 when the command starts a new visit of its line at this level:
# the line differs from the previous command at the same level, or the same
# statement starts again (loop iteration).
proc ::tcldbg::newVisit {lvl key line cmdText cmd} {
    variable visit
    variable prevLevel
    variable prevCmd
    if {$lvl > $prevLevel} {
        for {set l [expr {$prevLevel + 1}]} {$l <= $lvl} {incr l} {
            unset -nocomplain visit($l)
        }
    }
    set prevLevel $lvl
    set ensembleHop [expr {[string match ::tcl::* $cmd] && $cmdText eq $prevCmd}]
    set prevCmd $cmdText
    if {![info exists visit($lvl)]} {
        set visit($lvl) [list $key $line $cmdText]
        return 1
    }
    lassign $visit($lvl) k l first
    if {$k ne $key || $l != $line} {
        set visit($lvl) [list $key $line $cmdText]
        return 1
    }
    if {$cmdText eq $first && !$ensembleHop} {
        return 1
    }
    return 0
}

# The methods at proc level `lvl`, from the [info frame] number `top` down:
# the method of the command there, then those that called it with `next`.
proc ::tcldbg::methodChain {top lvl} {
    set out {}
    set cur [info level]
    for {set i $top} {$i > 0} {incr i -1} {
        set f [dict merge {cmd {}} [info frame $i]]
        # (The frames of a method that called another with `next` have no
        # level.)
        if {[dict exists $f level] && $cur - [dict get $f level] < $lvl} {
            break
        }
        if {[dict exists $f object]} {
            dict set f class [dict get $f object]
        }
        if {[dict exists $f class] && [dict exists $f method]
                && [dict get $f method] ne "TclDbgArm"} {
            set m "[dict get $f class] [dict get $f method]"
            if {$m ni $out} {
                lappend out $m
            }
        }
    }
    return $out
}

# Line offset, from the start of the command text bcmd, of the line that
# holds `cmd` when `cmd` is at line `line` of a braced word of bcmd: a script
# argument that the command evaluates, such as the body of `db eval`, of
# `db transaction`, or of a proc that runs it with `uplevel`. -1 if none.
#
# Tcl counts the lines of the source, also those joined by a backslash-newline,
# which a braced word holds as a space once parsed (a method body): the text
# of the line is searched a few lines up too, with its continuation lines
# joined and runs of white space taken as one space.
proc ::tcldbg::scriptLine {bcmd cmd line {exact 1}} {
    variable flatOf
    variable bracedOf
    set first [regsub -all {\s+} [string trim [lindex [split $cmd \n] 0]] " "]
    if {$first eq "" || $line < 1} {
        return -1
    }
    # (Cheap test first: the parsing below runs a few Tcl commands per
    # character. Both are kept: a class definition is searched once per
    # method.)
    if {![info exists flatOf($bcmd)]} {
        if {[array size flatOf] > 100} {
            array unset flatOf
            array unset bracedOf
        }
        set flatOf($bcmd) [regsub -all {\s+} [regsub -all {\\\n} $bcmd " "] " "]
    }
    if {[string first $first $flatOf($bcmd)] < 0} {
        return -1
    }
    if {![info exists bracedOf($bcmd)]} {
        set bracedOf($bcmd) [bracedWords $bcmd]
    }
    foreach word $bracedOf($bcmd) {
        lassign $word off lines
        set nl [llength $lines]
        for {set k [expr {$line - 1}]} {$k >= 0 && $k >= ($exact ? $line - 1 : $line - 9)} {incr k -1} {
            if {$k >= $nl} {
                continue
            }
            set text [lindex $lines $k]
            for {set m [expr {$k + 1}]} {$m < $nl && [regexp {(^|[^\\])(\\\\)*\\$} $text]} {incr m} {
                set text "[string range $text 0 end-1] [lindex $lines $m]"
            }
            if {[string first $first [regsub -all {\s+} $text " "]] >= 0} {
                return [expr {$off + $line - 1}]
            }
        }
    }
    return -1
}

# The braced words of a command, but its first word: a list of {<lines before
# the word> <list of its lines>}.
proc ::tcldbg::bracedWords {bcmd} {
    set out {}
    set n [string length $bcmd]
    set i 0
    set w 0
    while {$i < $n} {
        set c [string index $bcmd $i]
        if {$c in {" " "\t" "\r" "\n"}} {
            incr i
            continue
        }
        if {$c eq "\\" && [string index $bcmd $i+1] eq "\n"} {
            incr i 2
            continue
        }
        if {[string range $bcmd $i $i+2] eq "\{*\}" && ![string is space [string index $bcmd $i+3]]} {
            incr i 3
            set c [string index $bcmd $i]
        }
        switch -- $c {
            \{ { set end [closeBrace $bcmd $i] }
            \" { set end [closeQuote $bcmd $i] }
            default { set end [closeBare $bcmd $i] }
        }
        if {$end < $i} {
            # A `;` (the end of the command).
            break
        }
        if {$c eq "\{" && $w > 0} {
            lappend out [list [regexp -all \n [string range $bcmd 0 $i]] [split [string range $bcmd $i+1 $end-1] \n]]
        }
        incr w
        set i [expr {$end + 1}]
    }
    return $out
}

# Location {file line depth} of the command of eval frame i (absolute
# [info frame] number) when it is a command of a script argument: Tcl gives
# its line in that script, which a braced word of a command below holds (the
# command that evaluates it, or the call of the proc that runs it with
# `uplevel`). depth: the number of such scripts it is nested in. {} when the
# script is not found (`eval $script`, a script built at run time ...).
# Frames of source code: {file line 0}.
proc ::tcldbg::resolveFrame {i} {
    variable scriptAt
    set d [dict merge {cmd {}} [info frame $i]]
    if {[dict exists $d file]} {
        return [list [dict get $d file] [dict get $d line] 0]
    }
    if {[dict get $d type] eq "proc" && [llength [set r [methodAt $d]]]} {
        return [list {*}$r 0]
    }
    if {[dict get $d type] ne "eval" || ![dict exists $d line]} {
        return {}
    }
    set cmd [dict get $d cmd]
    set line [dict get $d line]
    # First the line itself in each script below, then a few lines up (see
    # scriptLine): a command in the body of an `if` compiled with the body
    # of `db eval` has its line counted from the start of that body, and
    # the same text a few lines up in the body of the `if` is not it.
    foreach exact {1 0} {
        set r [resolveIn $i $cmd $line $exact]
        if {$r ne "-"} {
            return $r
        }
    }
    return {}
}

# resolveFrame for one way of matching lines: "-" when no script holds the
# command.
proc ::tcldbg::resolveIn {i cmd line exact} {
    variable scriptAt
    # (The levels of [info frame] count from the level of the proc that
    # reads them.)
    set d [dict merge {cmd {}} [info frame $i]]
    for {set j [expr {$i - 1}]} {$j > 0} {incr j -1} {
        set b [dict merge {cmd {}} [info frame $j]]
        set id [list [dict get $b cmd] $cmd $line $exact]
        if {![info exists scriptAt($id)]} {
            if {[array size scriptAt] > 5000} {
                array unset scriptAt
            }
            set scriptAt($id) [scriptLine [dict get $b cmd] $cmd $line $exact]
        }
        if {$scriptAt($id) >= 0} {
            set r [resolveFrame $j]
            if {![llength $r]} {
                return {}
            }
            lassign $r file l depth
            return [list $file [expr {$l + $scriptAt($id)}] [expr {$depth + 1}]]
        }
        # Past the frames of a proc or method that runs the script with
        # `uplevel` (no level), down to the command at the script's level.
        # Past the commands of the same script too, such as an `if` whose
        # body holds the command: Tcl counts the lines of a script that it
        # compiled with the script (the body of `if` in the body of
        # `db eval`) from the start of the outer script.
        if {[dict get $b type] eq "eval" && [dict exists $b line] && [dict exists $b level]
                && [dict exists $d level] && [dict get $b level] == [dict get $d level]
                && [string first [string trim [lindex [split $cmd \n] 0]] [dict get $b cmd]] >= 0} {
            continue
        }
        if {[dict get $b type] eq "eval" && [dict exists $b line] && ![dict exists $b level]
                && ![dict exists $d level] && [dict exists $b proc] && [dict exists $d proc]
                && [dict get $b proc] eq [dict get $d proc]
                && [string first [string trim [lindex [split $cmd \n] 0]] [dict get $b cmd]] >= 0} {
            # (The same in top-level code: see collectFrames.)
            continue
        }
        if {[dict exists $b level] || !([dict exists $b method]
                || ([dict exists $b proc] && ![string match ::tcldbg::* [dict get $b proc]]))} {
            break
        }
    }
    return -
}

proc ::tcldbg::stop {reason top lvl {depth 0}} {
    set ::tcldbg::stopDepth $depth
    stopWith $reason [collectFrames $top $lvl]
}

# Stops with the given frames; extra: more fields of the stopped event.
proc ::tcldbg::stopWith {reason stack args} {
    variable frames
    variable stopped
    variable mode
    variable sticky
    if {[llength $::tcldbg::dataPending]} {
        if {$reason eq "step"} {
            set reason {data breakpoint}
            set args [concat $::tcldbg::dataPending $args]
        }
        set ::tcldbg::dataPending {}
    }
    set frames $stack
    set ::tcldbg::stepMethod $::tcldbg::nextMethod
    set ::tcldbg::nextMethod {}
    set stopped 1
    set mode run
    set sticky 0
    set ::tcldbg::lastUser {}
    updateLight
    event stopped reason s $reason {*}$args
    waitResume
    set stopped 0
    set frames {}
    tkResumed
    # Stepping needs the global trace; continuing only needs the proc traces.
    updateArm
    if {$::tcldbg::restart ne ""} {
        # Restart Frame: the proc is called again with the same arguments
        # and the current definition (stepping stops on its first line):
        # `tailcall` in its frame schedules the call for when the frame ends,
        # and `return -level` ends it now, whatever it was running (also
        # when stopped deeper). The tailcall result replaces the old result.
        lassign $::tcldbg::restart lv words
        set ::tcldbg::restart {}
        set ::tcldbg::restartSkip $words
        catch {uplevel #$lv [list tailcall {*}$words]}
        return -code return -level [expr {[info level] - $lv}] {}
    }
}

# Callback of the proc traces. While the global trace is on, it sees every
# command already. Nested procs with breakpoints each have a step trace on:
# Tcl then calls this once per trace for the same command, one call right
# after the other with no command in between, which [info cmdcount] shows:
# the later calls are skipped.
proc ::tcldbg::stepProc {cmd op} {
    variable lastCC
    # (While the global trace waits to be removed, its callback has seen this
    # command, see dropTrace.)
    if {!$::tcldbg::armed && [info cmdcount] - $lastCC > $::tcldbg::dupGap
            && ($::tcldbg::late eq "" || $cmd ne [lindex $::tcldbg::late 0])} {
        step $cmd $op 1
    }
    set lastCC [info cmdcount]
}

# [info frame] index of the traced command, from inside step: the frame
# below the trace callback's eval frame.
proc ::tcldbg::tracedFrame {} {
    for {set i [info frame]} {$i > 1} {incr i -1} {
        set f [dict merge {cmd {}} [info frame $i]]
        if {[dict get $f type] eq "eval" && [string match {::tcldbg::step*} [dict get $f cmd]]} {
            break
        }
    }
    return [expr {$i - 1}]
}

# 1 when the traced command runs in a script that a proc runs with
# `uplevel` (or Tk's bindings with `uplevel #0`): its frame belongs to a proc
# but has no level (the proc's variables are not those of the command).
# Step Over / Step Out do not stop there: it is inside the call being
# stepped over. Unless the stop was already in a script that this proc runs
# (stepCtx), such as a file sourced with `uplevel #0`; the agent's own
# procs run the program that way.
proc ::tcldbg::upleveled {} {
    set p [frameCtx]
    return [expr {$p ne "" && $p ne $::tcldbg::stepCtx && ![string match ::tcldbg::* $p]}]
}

# The stepCtx of the traced command.
proc ::tcldbg::frameCtx {} {
    set d [dict merge {cmd {}} [info frame [tracedFrame]]]
    if {[dict exists $d level]} {
        return {}
    }
    if {[dict exists $d proc]} {
        return [dict get $d proc]
    }
    # (Also a method that runs a script with `uplevel`. Not the commands of
    # a method called with TclOO's `next`, whose frames have no level
    # either: they are source code.)
    if {[dict get $d type] eq "eval" && [dict exists $d method] && [dict exists $d class]} {
        return "[dict get $d class] [dict get $d method]"
    }
    return {}
}

# Callback of the global trace (and of the proc traces, through stepProc).
# Runs before every traced command, so it returns as early as it can, with
# few commands: while a trace is on, Tcl does not compile commands inline,
# this proc included, so each command here costs a full command call.
proc ::tcldbg::step {cmd op {extra 0}} {
    if {$::tcldbg::busy} {
        return
    }
    if {[incr ::tcldbg::counter] >= 200} {
        ::tcldbg::tick
    }
    # Running freely without any breakpoint (global trace kept for Pause).
    if {$::tcldbg::light} {
        return
    }
    if {!$extra && $::tcldbg::again ne ""} {
        # The global trace, turned on by a stop in a proc trace, also gets
        # the command stopped on, when another proc trace follows (see the
        # end of this proc): it has been seen. `late` is empty once it runs.
        set seen [expr {$::tcldbg::late ne "" && $cmd eq $::tcldbg::again}]
        set ::tcldbg::again {}
        if {$seen} {
            return
        }
    }
    # Continue: a package loads without the global trace (see skipPackage).
    if {$::tcldbg::mode eq "run" && ([string match {package require *} $cmd]
            || [string match {::package require *} $cmd]) && [skipPackage $extra]} {
        return
    }
    # The traced command is the frame below the eval frame of the trace
    # callback (relative frame number measured by calibrate).
    set d [dict merge {cmd {}} [info frame $::tcldbg::frameOff($extra)]]
    if {$::tcldbg::mode eq "calibrate"} {
        calibFrame $cmd $d $extra
        return
    }
    # Source frames start with: type source line <n> file <f> cmd <text>.
    # Reading them by position is much faster than as a dict.
    lassign $d - - - line kf file - text
    set depth 0
    if {$kf ne "file"} {
        if {[dict exists $d file]} {
            set file [dict get $d file]
            set line [dict get $d line]
            set text [dict get $d cmd]
        } elseif {[dict get $d type] eq "proc" && ![dict exists $d proc]
                && [array size ::tcldbg::itclAt]
                && [llength [set r [itclFrame [expr {[info level] - 1 - $extra}] $d]]]} {
            # An itcl method (see itclFrame).
            lassign $r file line
            set text [dict get $d cmd]
        } elseif {[dict get $d type] eq "proc" && [dict exists $d proc]
                && [info exists ::tcldbg::procAt([dict get $d proc])]} {
            # A proc defined by a script that Tcl evaluated from its text
            # (see onProc): its body has no file; its lines count from the
            # line of `proc`.
            lassign $::tcldbg::procAt([dict get $d proc]) - file start
            set line [expr {$start + [dict get $d line] - 1}]
            set text [dict get $d cmd]
        } elseif {[dict exists $d method] && [dict get $d method] eq "TclDbgArm"} {
            # The debugger's TclOO filter (see syncMethod).
            return
        } elseif {[dict get $d type] eq "proc" && [llength [set r [methodAt $d]]]} {
            # A constructor, ... (see methodAt).
            lassign $r file line
            set text [dict get $d cmd]
        } elseif {[dict get $d type] eq "eval"
                && !([dict exists $d proc] && [dict exists $d level]
                     && [string match ::tcldbg::* [dict get $d proc]])
                && [llength [set r [resolveFrame [tracedFrame]]]]} {
            # (Top-level code runs with `uplevel #0` in the agent's main
            # proc: its frames name that proc, with no level.)
            # A command of a script that a command evaluates, such as the
            # body of `db eval` (see resolveFrame): its own line.
            lassign $r file line depth
            set text [dict get $d cmd]
        } elseif {[dict get $d type] eq "eval"} {
            # Bytecode compiled before the trace was turned on runs its
            # commands again from their text, in an eval frame above the
            # source frame. Also a user's `eval` (its commands then count as
            # being on the line of the eval).
            set below [dict merge {cmd {}} [info frame [expr {[tracedFrame] - 1}]]]
            if {![dict exists $below file]
                    || [string first [dict get $d cmd] [dict get $below cmd]] < 0} {
                return
            }
            set file [dict get $below file]
            set line [dict get $below line]
            set text [dict get $d cmd]
        } else {
            return
        }
    }
    if {$::tcldbg::hotOn} {
        set file [realFile $file]
    }
    if {$file ne $::tcldbg::lastFile} {
        set ::tcldbg::lastFile $file
        set ::tcldbg::lastKey [keyOf $file]
    }
    # Fast exits: Tcl / Tk library code and the agent, and files without
    # breakpoints while the program runs freely.
    set key $::tcldbg::lastKey
    if {$key eq ""} {
        if {$::tcldbg::mode in {next stepOut}} {
            skipLibrary $extra
        } elseif {$::tcldbg::mode eq "run" && (![dict exists $::tcldbg::agentTails [file tail $file]]
                || ![dict exists $::tcldbg::agentKeys [fileKey $file]])} {
            skipLibraryRun $extra
        }
        return
    }
    if {$::tcldbg::ooDepth && !$extra && $::tcldbg::mode eq "run"
            && [expr {[info level] - 1}] > [lindex $::tcldbg::ooLevels end]
            && ![info exists ::tcldbg::bp($key,$line)]} {
        # Code that a method with a breakpoint calls (see skipDeeper).
        skipDeeper [expr {[lindex $::tcldbg::ooLevels end] + 1}]
        return
    }
    if {$::tcldbg::mode eq "run" && ![info exists ::tcldbg::bpFiles($key)]} {
        return
    }
    set lvl [expr {[info level] - 1 - $extra}]
    if {$::tcldbg::mode eq "run"} {
        if {![info exists ::tcldbg::bp($key,$line)]} {
            # Not a breakpoint line: only note that this level left its line.
            set ::tcldbg::visit($lvl) {}
            return
        }
    } else {
        # The program's command that library code may run under (see
        # skipLibrary).
        set ::tcldbg::lastUser [list $cmd $lvl]
        if {$extra && [llength $::tcldbg::skip]
                && !($lvl > $::tcldbg::stepLevel && $::tcldbg::mode in {next stepOut})} {
            # A proc trace is on (see skipLibrary): trace everything again.
            # Not inside the call being stepped over: the proc trace is
            # enough for its breakpoints, and the skip ends with the call.
            arm
        }
        if {!$extra && $lvl > $::tcldbg::stepLevel && $::tcldbg::mode in {next stepOut}
                && ![info exists ::tcldbg::bp($key,$line)]} {
            # (Not on a breakpoint line, which may be the first command of
            # the call: the proc trace does not run for this command.)
            # Inside the call being stepped over (see skipDeeper). A method
            # with a breakpoint that the call reaches (ooEnter) has its own
            # commands traced, for its breakpoints, and the calls it makes
            # run untraced: the same as Continue (see above).
            set ol [expr {$::tcldbg::ooDepth ? [lindex $::tcldbg::ooLevels end] : -1}]
            if {$ol <= $::tcldbg::stepLevel} {
                skipDeeper [expr {$::tcldbg::stepLevel + 1}]
                return
            }
            if {$lvl > $ol} {
                skipDeeper [expr {$ol + 1}]
                return
            }
        }
    }
    variable mode
    variable stepLevel
    variable bp
    variable exiting
    if {$exiting} {
        return
    }
    # (On the text: [lindex] would parse the whole command, values included.)
    if {[string match ::tcldbg::* $cmd]} {
        # The agent's commands that Tcl runs for the program's command, such
        # as the channel transform that sends `puts` output to VS Code.
        return
    }
    if {$mode in {next stepOut} && $lvl <= $stepLevel
            && ![info exists bp($key,$line)] && [upleveled]} {
        # (Not a new visit of the line of the call being stepped over.)
        # Step Over runs a proc or method with all it does, also the script
        # argument that it runs with `uplevel`.
        return
    }
    if {[dict exists $d object]} {
        # (A method of an object, not of its class.)
        dict set d class [dict get $d object]
    }
    if {$lvl == $stepLevel && $mode in {next stepOut} && [llength $::tcldbg::stepMethod]
            && [dict exists $d class] && [dict exists $d method]
            && ![info exists bp($key,$line)]} {
        set m "[dict get $d class] [dict get $d method]"
        if {$m ne [lindex $::tcldbg::stepMethod 0] && $m ni $::tcldbg::stepMethod} {
            # A method that the stepped one calls with TclOO's `next` (run at
            # the same level, see below): stepped over. Its lines are not
            # visits of this level, so that the line of the `next` call is
            # not taken as a new visit when the call returns.
            return
        }
    }
    if {![newVisit $lvl $key $line $text $cmd]} {
        return
    }
    set reason {}
    switch -- $mode {
        entry { if {$key eq [fileKey $::tcldbg::script]} { set reason entry } }
        pause { set reason pause }
        stepIn { set reason step }
        next {
            # Also the commands of a script argument that runs at this
            # level (body of `db eval` ...): it is stepped like a loop body.
            if {$lvl <= $stepLevel} {
                set reason step
            }
        }
        stepOut {
            if {$lvl < $stepLevel || ($lvl == $stepLevel && $depth < $::tcldbg::stepDepth)} {
                set reason step
            }
        }
    }
    if {$lvl == $stepLevel && $mode in {next stepOut} && [llength $::tcldbg::stepMethod]
            && [dict exists $d class] && [dict exists $d method]} {
        # TclOO's `next` runs the method it calls at the level of its
        # caller. Another method at the level of the step: one that called
        # the stepped method with `next` (stepped out to), or one that it
        # calls with `next` (stepped over).
        set m "[dict get $d class] [dict get $d method]"
        if {$m ne [lindex $::tcldbg::stepMethod 0]} {
            if {$m in $::tcldbg::stepMethod} {
                set reason step
            } else {
                set reason {}
            }
        }
    }
    if {[info exists bp($key,$line)] && [bpHit $key $file $line $lvl] && $reason eq ""} {
        set reason breakpoint
    }
    if {$reason ne "" && $::tcldbg::restartSkip ne ""} {
        # Restart Frame: not on the call itself, on the first line inside it.
        set skip $::tcldbg::restartSkip
        set ::tcldbg::restartSkip {}
        if {$cmd eq $skip} {
            return
        }
    }
    if {$reason ne ""} {
        set ::tcldbg::nextMethod [methodChain [expr {[info frame] + $::tcldbg::frameOff($extra)}] $lvl]
        set ::tcldbg::stepCtx [frameCtx]
        stop $reason [tracedFrame] $lvl $depth
        if {$extra && $::tcldbg::armed && [lateCommand]} {
            set ::tcldbg::again $cmd
        }
        # The command runs after the stop: library code it runs can be
        # skipped by the next step.
        set ::tcldbg::lastUser [list $cmd $lvl]
    }
}

# A breakpoint's line is reached at level `lvl` (also while stepping, so
# that logpoints log and hit counts count): checks its condition and hit
# count, writes the message of a logpoint. 1 when the program stops there.
proc ::tcldbg::bpHit {key file line lvl} {
    variable bp
    lassign $bp($key,$line) cond hitOp hitCount log
    if {![hitTest $cond $hitOp $hitCount ::tcldbg::bpHits($key,$line) $lvl "[file tail $key]:$line"]} {
        return 0
    }
    if {$log eq ""} {
        return 1
    }
    # Logpoint: the message with Tcl substitutions ($var, [command]) done
    # in the frame of the line; the program goes on.
    if {[catch {uplevel #$lvl [list subst $log]} text]} {
        set text "$log (error: $text)"
    }
    event output category s console output s "$text\n" file s [file nativename $file] line n $line
    return 0
}

# Condition (evaluated at level `lvl`) and hit count (counter in variable
# `counter`) of a breakpoint: 1 when it is hit.
proc ::tcldbg::hitTest {cond hitOp hitCount counter lvl where} {
    if {$cond ne ""} {
        if {[catch {uplevel #$lvl [list expr $cond]} hit]} {
            event output category s stderr output s "Breakpoint condition error ($where): $hit\n"
        } elseif {!([string is true -strict $hit] || ([string is double -strict $hit] && $hit != 0))} {
            return 0
        }
    }
    set n [incr $counter]
    switch -- $hitOp {
        "" { set ok 1 }
        == { set ok [expr {$n == $hitCount}] }
        >= { set ok [expr {$n >= $hitCount}] }
        > { set ok [expr {$n > $hitCount}] }
        <= { set ok [expr {$n <= $hitCount}] }
        < { set ok [expr {$n < $hitCount}] }
        % { set ok [expr {$n % $hitCount == 0}] }
        default { set ok 1 }
    }
    return $ok
}
