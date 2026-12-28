# Tcl/Tk debug agent: tracing scope.
#
# Part of debugger/agent.tcl, which sources the files of debugger/agent/ in
# order (see "Modules" there) into the ::tcldbg namespace.

# ---------------------------------------------------------------- Tracing scope
#
# Every command run under an `enterstep` trace calls ::tcldbg::step, which
# costs far more than the command itself. Two kinds of step traces are used:
#
# - Proc traces: while the program runs freely, each proc whose body holds a
#   breakpoint carries its own `enterstep` trace. Tcl turns it on when the
#   proc is called and off when it returns, so only those procs (and what
#   they call) pay the price. Procs are found when they are defined, by a
#   `leave` trace on `proc`.
# - The global trace: an `enterstep` trace on ::tcldbg::armer, run as a
#   coroutine that yields. Tcl keeps the step trace of a command on until the
#   command returns, so while the coroutine is suspended every command of the
#   interpreter is traced. It can be turned on at any time (arm) and off
#   (disarm), unlike a trace on a command that is already running. It is on
#   while stepping, pausing, before the entry stop, when a breakpoint is not
#   in a proc body (top-level code, Tk scripts, TclOO methods...). Pause
#   turns it on from onLimit (command limit), so it need not be on to stop
#   a loop; without a command limit (no child interpreter), it stays on when
#   there is no breakpoint at all, so that Pause can stop any loop.
#
# Tcl 8.6 details:
# - A trace callback restores the interpreter flags when it returns, among
#   them the one that stops inline compilation while traces are on. So a
#   trace created inside a callback when no other trace is on would miss the
#   commands compiled inline. The agent only arms inside step callbacks
#   (another step trace is on) or outside any callback (start, event loop).
# - Bytecode compiled before a trace is turned on runs its commands again
#   from their text: they show up in an eval frame (see step).
# - A step trace removed by its own callback crashes Tcl when a step trace
#   started after it is on (a proc with a breakpoint, called while the global
#   trace is on): Tcl looks for the next trace after the removed one. So a
#   step callback never removes a step trace itself: see dropTrace.

proc ::tcldbg::armer {} {
    yield
}

# Removes a step trace. Inside a step callback, an `enter` trace on the
# traced command does it (lateDrop): Tcl runs it once all the step callbacks
# of the command are over, before the command itself.
proc ::tcldbg::dropTrace {name callback} {
    variable lateDrops
    if {[lateCommand]} {
        dict set lateDrops [list $name $callback] 1
        return
    }
    dropNow $name $callback
}

# Inside a step callback: 1, and `late` is set until the traced command runs.
proc ::tcldbg::lateCommand {} {
    variable late
    for {set lvl [info level]} {$lvl > 0} {incr lvl -1} {
        set words [info level $lvl]
        if {[lindex $words 0] ni {::tcldbg::step ::tcldbg::stepProc}} {
            continue
        }
        set cmd [lindex $words 1]
        if {$late ne "" && [lindex $late 0] ne $cmd} {
            # (Its command never ran.)
            catch {trace remove execution [lindex $late 1] enter [lindex $late 2]}
            set late {}
        }
        if {$late eq ""} {
            if {[catch {
                uplevel #[expr {$lvl - 1}] [list namespace which -command [lindex $cmd 0]]
            } on] || $on eq ""} {
                break
            }
            set late [list $cmd $on [list ::tcldbg::lateDrop $lvl]]
            trace add execution $on enter [lindex $late 2]
        }
        return 1
    }
    return 0
}

proc ::tcldbg::dropNow {name callback} {
    catch {trace remove execution $name enterstep $callback}
    if {$name eq "::tcldbg::armer"} {
        # Removing the trace also ends its running step trace.
        catch {::tcldbg::armedCo}
    }
}

# Adds a step trace, or keeps the one that dropTrace is about to remove.
# 1 when it is a new one.
proc ::tcldbg::keepTrace {name callback} {
    variable lateDrops
    if {[dict exists $lateDrops [list $name $callback]]} {
        dict unset lateDrops [list $name $callback]
        return 0
    }
    trace add execution $name enterstep $callback
    return 1
}

proc ::tcldbg::lateDrop {lvl cmd op} {
    variable late
    variable lateDrops
    # (The agent may run the same command before its callback is over.)
    if {[info level] != $lvl || $cmd ne [lindex $late 0]} {
        return
    }
    lassign $late - on callback
    set late {}
    set drops $lateDrops
    set lateDrops {}
    trace remove execution $on enter $callback
    foreach t [dict keys $drops] {
        dropNow {*}$t
    }
}

proc ::tcldbg::arm {} {
    variable armed
    endSkip
    if {$armed} return
    set armed 1
    if {$::tcldbg::limited} {
        ::tcldbg::timeslice 0
    }
    if {[keepTrace ::tcldbg::armer ::tcldbg::step]} {
        coroutine ::tcldbg::armedCo ::tcldbg::armer
    }
    warmErrors
}

proc ::tcldbg::disarm {{reset 1}} {
    variable armed
    if {$reset} {
        endSkip
    }
    if {!$armed} return
    set armed 0
    if {$::tcldbg::limited} {
        ::tcldbg::timeslice 1
    }
    dropTrace ::tcldbg::armer ::tcldbg::step
    # Disarming inside a step callback, with no other trace on, leaves Tcl
    # compiling without inlining (about 10 times slower) until a step trace
    # starts and ends outside a callback: calling a proc with a breakpoint
    # does it, and so does resetFlags from the event loop.
    after cancel ::tcldbg::resetFlags
    if {$reset} {
        after idle ::tcldbg::resetFlags
    }
    warmErrors
}

proc ::tcldbg::resetFlags {} {}
proc ::tcldbg::noop {args} {}
trace add execution ::tcldbg::resetFlags enterstep ::tcldbg::noop

# Stepping over library code. With "next" / "step out", the first command of
# library code seen under the global trace turns the trace off until the
# program's command that runs it (lastUser) returns: a `leave` trace on that
# command turns it on again (libReturn). So stepping over a call into a
# package costs about what the call costs, not a callback per command.
# Not with "step in" (it stops in the program's procs that library code
# calls back), over the event loop (it runs the program's scripts), nor
# while methods with breakpoints run (they need the global trace). A
# breakpoint outside procs and methods in a script that library code runs
# meanwhile is not hit (breakpoints in procs and methods are).
#
# The trace is turned off inside a step callback, with no other trace on:
# Tcl then keeps compiling without inlining (see disarm), which also makes
# turning it on again inside the `leave` callback safe. A proc trace that
# starts meanwhile (a proc with a breakpoint) would reset that when it
# ends: its first callback turns the global trace on again (see step).
proc ::tcldbg::skipLibrary {extra} {
    variable lastUser
    variable skip
    variable armed
    if {$extra || !$armed || [llength $skip] || ![llength $lastUser]
            || $::tcldbg::ooDepth || $::tcldbg::sticky} {
        return
    }
    lassign $lastUser cmd lvl
    set lastUser {}
    if {[catch {uplevel #$lvl [list namespace which -command [lindex $cmd 0]]} name]
            || $name eq "" || $name in {::update ::vwait ::tkwait}} {
        # (The event loop runs the program's scripts, which may hold
        # breakpoints outside procs, under the Tk library's bindings.)
        return
    }
    trace add execution $name leave [list ::tcldbg::libReturn $lvl]
    set skip [list $name $lvl]
    disarm 0
}

# Same while the program runs freely and the global trace is on only for a
# method with a breakpoint (or a proc that got one while running): the
# first library command seen turns the trace off until the library proc or
# method that runs it returns. A call back into a method with a breakpoint
# turns it on again (ooEnter), and procs with a breakpoint have their own
# trace. Not with breakpoints outside procs and methods (library code, such
# as Tk's bindings, may run the program's scripts).
# (Not for the agent's own code, such as the TclOO filter, see syncMethod.)
proc ::tcldbg::skipLibraryRun {extra} {
    variable skip
    variable armed
    variable globalBp
    if {$extra || !$armed || [llength $skip]} {
        return
    }
    foreach {k n} [array get globalBp] {
        if {$n} {
            return
        }
    }
    # Level of the traced command (see step), run by the proc at that level.
    set lvl [expr {[info level] - 2}]
    if {$lvl < 1 || [catch {
        set name [uplevel #[expr {$lvl - 1}] [list namespace which -command [lindex [info level $lvl] 0]]]
    }] || $name eq "" || [string match ::tcldbg::* $name]} {
        # (::tcldbg::armer: the agent's own command that holds the trace.)
        return
    }
    trace add execution $name leave [list ::tcldbg::libReturn [expr {$lvl - 1}]]
    set skip [list $name [expr {$lvl - 1}]]
    disarm 0
}

# Continue (the global trace on for a breakpoint outside procs): `package
# require` runs without the global trace until it returns, so the commands
# of the package (and of precompiled code, tbcload) are not traced one by
# one. Procs and methods with breakpoints have their own traces; a file
# with breakpoints that the package sources turns the global trace on again
# (onSkippedSource). 1 when the skip started.
proc ::tcldbg::skipPackage {extra} {
    variable skip
    variable armed
    if {$extra || !$armed || [llength $skip] || $::tcldbg::sticky || $::tcldbg::ooDepth} {
        return 0
    }
    # Level of the traced command (see step).
    set lvl [expr {[info level] - 2}]
    trace add execution ::package leave [list ::tcldbg::libReturn $lvl]
    trace add execution ::source enter ::tcldbg::onSkippedSource
    set skip [list ::package $lvl]
    disarm 0
    return 1
}

proc ::tcldbg::onSkippedSource {cmd op} {
    if {![catch {fileKey [file normalize [lindex $cmd end]]} key]
            && [info exists ::tcldbg::bpFiles($key)]} {
        arm
    }
}

# `leave` trace of the command run while skipping library code.
proc ::tcldbg::libReturn {lvl args} {
    variable skip
    # (The callback runs one level above the command's. TclOO's `next`, as
    # in the filter of methods with breakpoints, runs in the level of the
    # method that calls it, one more.)
    set l [expr {[info level] - 1}]
    if {[llength $skip] && ($l <= $lvl
            || ($l == $lvl + 1 && [lindex $skip 0] eq "::oo::Helpers::next"))} {
        if {$::tcldbg::mode in {next stepOut}} {
            arm
        } else {
            endSkip
            if {$::tcldbg::mode eq "run" && !$::tcldbg::stopped} {
                updateArm
            }
        }
    }
}

# Step Over / Step Out, and Continue in a method with a breakpoint: the
# calls made at level `level` (from level - 1) run without the global trace
# until they return, like library code (see skipLibrary): a callback per
# command of a call that may run millions of them would make stepping over
# it take minutes. Procs and methods with breakpoints have their own traces
# and stop there; a breakpoint outside procs and methods in a script that
# such a call runs (uplevel, event loop) is not hit meanwhile.
proc ::tcldbg::skipDeeper {level} {
    variable skip
    variable armed
    variable globalBp
    if {!$armed || [llength $skip] || $::tcldbg::sticky} {
        return
    }
    if {$::tcldbg::mode eq "run"} {
        # (Continue: the global trace is on for breakpoints outside procs.)
        foreach {k n} [array get globalBp] {
            if {$n} {
                return
            }
        }
    }
    if {[catch {
        set name [uplevel #[expr {$level - 1}] [list namespace which -command [lindex [info level $level] 0]]]
    }] || $name eq "" || [string match ::tcldbg::* $name]} {
        return
    }
    set more {}
    if {$name eq "::oo::Helpers::next"} {
        # A method called through a filter (TclDbgArm): `info level` shows
        # the filter's `next`, run inside the call, not the command that made
        # it. That command is the object's command or its `my`: both get the
        # `leave` trace, the first return to level - 1 ends the skip.
        if {[catch {
            set obj [uplevel #$level {self object}]
            set my [info object namespace $obj]::my
        }]} {
            return
        }
        set name $obj
        set more [list $my]
    }
    foreach n [list $name {*}$more] {
        trace add execution $n leave [list ::tcldbg::libReturn [expr {$level - 1}]]
    }
    set skip [list $name [expr {$level - 1}] {*}$more]
    disarm 0
}

# Ends skipping library code (arm calls it).
proc ::tcldbg::endSkip {} {
    variable skip
    if {[llength $skip]} {
        set more [lassign $skip name lvl]
        set skip {}
        foreach n [list $name {*}$more] {
            catch {trace remove execution $n leave [list ::tcldbg::libReturn $lvl]}
        }
        if {$name eq "::package"} {
            catch {trace remove execution ::source enter ::tcldbg::onSkippedSource}
        }
    }
}

# light: the program runs freely without any breakpoint, step only counts.
proc ::tcldbg::updateLight {} {
    variable light
    variable mode
    variable bpFiles
    set light [expr {$mode eq "run" && ![array size bpFiles]}]
}

# True when the global trace is needed while the program runs freely.
proc ::tcldbg::needGlobal {} {
    variable mode
    variable sticky
    variable globalBp
    variable bpFiles
    if {$mode ne "run" || $sticky || $::tcldbg::ooDepth > 0} {
        return 1
    }
    if {![array size bpFiles]} {
        # No breakpoint: without a command limit, keep Pause able to stop
        # anywhere.
        return [expr {!$::tcldbg::limited}]
    }
    foreach {k n} [array get globalBp] {
        if {$n} {
            return 1
        }
    }
    return 0
}

proc ::tcldbg::updateArm {} {
    updateLight
    if {[needGlobal]} {
        arm
    } else {
        disarm
    }
}

# Line ranges {start end} of the proc and method bodies of a script, found
# without running it: top-level `proc` commands, also inside `namespace eval`
# bodies, and the methods and constructors of `oo::class create` /
# `oo::define` (not the destructors: neither TclOO filters nor the trace of
# the class apply to them, see "TclOO methods"). `methods`: 1 inside a class
# definition script, 2 inside an object's. The ranges of the destructors and
# methods of objects are added to scanGlobal: a proc that defines them holds
# their lines.
proc ::tcldbg::scanProcs {text first {methods 0}} {
    set out {}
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
        if {[catch {llength $cmd} len]} {
            continue
        }
        set w0 [lindex $cmd 0]
        set end [expr {$start + [regexp -all \n $cmd]}]
        if {$w0 in {proc ::proc} && $len == 4} {
            lappend out [list $start $end]
            # (Classes that the proc creates.)
            scanBody $cmd $start scanProcs
        } elseif {$w0 in {namespace ::namespace} && [lindex $cmd 1] eq "eval" && $len >= 4} {
            lappend out {*}[scanBody $cmd $start scanProcs]
        } elseif {$methods == 2 && $w0 eq "method" || $methods == 1 && $w0 eq "destructor"
                || $methods == 1 && $w0 eq "self" && $len > 2
                || $w0 in {oo::objdefine ::oo::objdefine} && $len > 3
                || $w0 in {oo::define ::oo::define} && [lindex $cmd 2] in {destructor self}} {
            lappend ::tcldbg::scanGlobal [list $start $end]
        } elseif {$w0 in {oo::objdefine ::oo::objdefine} && $len == 3
                || $methods == 1 && $w0 eq "self" && $len == 2} {
            scanBody $cmd $start scanProcs 2
        } elseif {$w0 in {method ::oo::define::method} && $len == 4 && $methods
                || $w0 eq "constructor" && $len == 3 && $methods == 1} {
            # A method or constructor in a class definition script.
            lappend out [list $start $end]
        } elseif {$w0 in {oo::define ::oo::define} && ($len == 6 && [lindex $cmd 2] eq "method"
                || $len == 5 && [lindex $cmd 2] eq "constructor")} {
            lappend out [list $start $end]
        } elseif {($w0 in {oo::define ::oo::define} && $len == 3)
                || ($w0 in {oo::class ::oo::class} && [lindex $cmd 1] eq "create" && $len == 4)} {
            lappend out {*}[scanBody $cmd $start {scanProcs} 1]
        }
    }
    return $out
}

# scanProcs on the last word of a command (a script body).
proc ::tcldbg::scanBody {cmd start scan {methods 0}} {
    set body [lindex $cmd end]
    set i [string last $body $cmd]
    if {$i < 0} {
        return {}
    }
    set off [regexp -all \n [string range $cmd 0 $i-1]]
    return [scanProcs $body [expr {$start + $off}] $methods]
}

proc ::tcldbg::staticProcsOf {key file} {
    variable staticProcs
    if {![info exists staticProcs($key)]} {
        set staticProcs($key) {}
        set ::tcldbg::scanGlobal {}
        catch {
            set f [openSource $file]
            try {
                set staticProcs($key) [scanProcs [read $f] 1]
            } finally {
                close $f
            }
        }
        set ::tcldbg::staticGlobal($key) $::tcldbg::scanGlobal
    }
    return $staticProcs($key)
}

proc ::tcldbg::hasBp {key start end} {
    variable bpFiles
    if {[info exists bpFiles($key)]} {
        foreach line $bpFiles($key) {
            if {$line > $start && $line <= $end} {
                return 1
            }
        }
    }
    return 0
}

# Puts or removes the step trace of a proc, by its breakpoints. Returns 1
# when a trace was added.
proc ::tcldbg::syncProc {key start end name} {
    if {[info commands $name] eq ""} {
        return 0
    }
    set traced 0
    foreach t [trace info execution $name] {
        if {[lindex $t 1] eq "::tcldbg::stepProc"} {
            set traced [expr {![dict exists $::tcldbg::lateDrops [list $name ::tcldbg::stepProc]]}]
        }
    }
    set want [hasBp $key $start $end]
    if {$want && !$traced} {
        return [keepTrace $name ::tcldbg::stepProc]
    }
    if {!$want && $traced} {
        dropTrace $name ::tcldbg::stepProc
    }
    return 0
}

# `leave` trace on `proc`: records where the proc is defined and traces it
# when it holds a breakpoint.
# 1 when `file` (a script being sourced) is precompiled code (tbcload,
# TclPro ByteCode): its text holds no Tcl source.
proc ::tcldbg::precompiled {file} {
    variable precompiledFile
    if {$file eq ""} {
        return 0
    }
    if {![info exists precompiledFile($file)]} {
        set head {}
        catch {
            set f [open $file rb]
            set head [read $f 4096]
            close $f
        }
        set precompiledFile($file) [expr {[string first "TclPro ByteCode" $head] >= 0
            || [string first "tbcload" $head] >= 0}]
    }
    return $precompiledFile($file)
}

proc ::tcldbg::onProc {cmd code result op} {
    variable procs
    variable alive
    if {$::tcldbg::hotSkip} {
        return
    }
    if {$code != 0 || [catch {
        set name [uplevel 1 [list namespace which -command [lindex $cmd 1]]]
    }]} {
        return
    }
    # A name that Tcl has looked up keeps the command it names: without it,
    # [info frame] crashes in a proc that deletes or defines itself again
    # while it runs, as Itcl does when it loads. (A copy, never used
    # otherwise; the previous definition may still run.)
    if {$name ne ""} {
        set ref [format %s $name]
        namespace which -command $ref
        set alive($name) [list $ref {*}[expr {[info exists alive($name)]
            ? [lrange $alive($name) 0 0] : ""}]]
    }
    # The frame of the `proc` command: the first frame below this callback
    # that is not the agent's (the global trace's frames may sit in between).
    # Only the agent's frames are skipped: a proc defined by a script that
    # has no file (eval, a module read and evaluated) is not the program's
    # file below, such as the line of its `package require`.
    set d {}
    for {set i [expr {[info frame] - 2}]} {$i > 0} {incr i -1} {
        set f [dict merge {cmd {}} [info frame $i]]
        if {[dict get $f type] eq "eval" && [string match ::tcldbg::* [dict get $f cmd]]} {
            continue
        }
        if {[dict exists $f file] && [dict exists $::tcldbg::agentKeys [fileKey [dict get $f file]]]} {
            continue
        }
        if {[dict exists $f proc] && [string match ::tcldbg::* [dict get $f proc]]
                && ![dict exists $f file] && [dict get $f type] ne "eval"} {
            continue
        }
        set d $f
        break
    }
    if {[dict exists $d type] && [dict get $d type] eq "eval" && ![dict exists $d file]} {
        # A script that Tcl evaluates from its text (the body of a
        # `namespace eval` compiled before a trace changed, ...): its lines
        # count from the script. Its place in the command of a frame below
        # that has a file gives the line in the file.
        # Not for precompiled code (tbcload): its file holds no text to find
        # (the command below is `tbcload::bceval` and its bytecode, often
        # megabytes long, searched again for every proc it defines).
        set text [dict get $d cmd]
        if {[precompiled [info script]]} {
            # ([info frame] on the frames of precompiled code below can
            # crash Tcl: the process ends with no error.)
            set text {}
        }
        for {incr i -1} {$text ne "" && $i > 0} {incr i -1} {
            set f [dict merge {cmd {}} [info frame $i]]
            if {![dict exists $f file] || ![dict exists $f line]} {
                continue
            }
            if {[string match {*tbcload::bceval*} [string range [dict get $f cmd] 0 200]]} {
                break
            }
            set at [string first $text [dict get $f cmd]]
            if {$at >= 0} {
                set d [dict replace $f cmd $text line [expr {[dict get $f line]
                    + [regexp -all \n [string range [dict get $f cmd] 0 $at-1]]}]]
            }
            break
        }
    }
    if {$name eq "" || ![dict exists $d file] || ![dict exists $d line]} {
        return
    }
    # (Library files too: they are the program's code while they hold
    # breakpoints.)
    dict set d file [realFile [dict get $d file]]
    set key [fileKey [dict get $d file]]
    if {[dict exists $::tcldbg::agentKeys $key]} {
        return
    }
    set start [dict get $d line]
    set end [expr {$start + [regexp -all \n [dict get $d cmd]]}]
    set list {}
    if {[info exists procs($key)]} {
        foreach p $procs($key) {
            if {[lindex $p 2] ne $name} {
                lappend list $p
            }
        }
    }
    lappend list [list $start $end $name]
    set procs($key) $list
    if {[keyOf [dict get $d file]] ne ""} {
        set ::tcldbg::procAt($name) [list $key [dict get $d file] $start $end]
    } else {
        unset -nocomplain ::tcldbg::procAt($name)
    }
    syncProc $key $start $end $name
}
