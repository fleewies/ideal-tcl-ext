# Tcl/Tk debug agent: TclOO methods and calibration.
#
# Part of debugger/agent.tcl, which sources the files of debugger/agent/ in
# order (see "Modules" there) into the ::tcldbg namespace.

# ---------------------------------------------------------------- TclOO methods
#
# A method is not a command: it cannot carry an `enterstep` trace. So for a
# class with a breakpoint in one of its methods, the agent adds a filter
# method (TclDbgArm, not exported) to the class: called around every method
# call on its objects, it turns the global trace on while a method with a
# breakpoint runs, and off when it returns. The filter runs as ordinary code
# (not in a trace callback), so it can do both cleanly; `next` keeps
# `upvar`, `uplevel` and `info level` as without the filter. Methods are
# found when they are defined, by a `leave` trace on ::oo::define::method.

# meths(<fileKey>): list of {start end classes method body} of the methods
# defined in that file. bpMethod(<class>,<method>): the method holds a breakpoint.
# ooDepth: running methods with a breakpoint.
namespace eval ::tcldbg {
    variable meths
    array set meths {}
    variable bpMethod
    array set bpMethod {}
    variable bpName
    array set bpName {}
    variable ooDepth 0
}

# All classes (instances of oo::class and of its subclasses).
proc ::tcldbg::allClasses {} {
    set out {}
    set metas [list ::oo::class]
    while {[llength $metas]} {
        set metas [lassign $metas m]
        lappend out {*}[info class instances $m]
        lappend metas {*}[info class subclasses $m]
    }
    return [lsort -unique $out]
}

proc ::tcldbg::onMethod {cmd code result op} {
    variable meths
    if {$::tcldbg::hotSkip} {
        return
    }
    if {$code != 0 || [catch {
        set d [dict merge {cmd {}} [info frame [expr {[info frame] - 2}]]]
    }] || ![dict exists $d file] || ![dict exists $d line]} {
        return
    }
    dict set d file [realFile [dict get $d file]]
    set key [fileKey [dict get $d file]]
    if {[dict exists $::tcldbg::agentKeys $key]} {
        return
    }
    set name [lindex $cmd end-2]
    set body [lindex $cmd end]
    set ::tcldbg::keyFile($key) [dict get $d file]
    set start [dict get $d line]
    set end [expr {$start + [regexp -all \n [dict get $d cmd]]}]
    set list {}
    if {[info exists meths($key)]} {
        foreach m $meths($key) {
            if {[lrange $m 0 1] ne [list $start $end]} {
                lappend list $m
            }
        }
    }
    # Its class is found when it gets a breakpoint (see syncMethod).
    lappend list [list $start $end {} $name $body]
    set meths($key) $list
    syncMethod $key {*}[lindex $list end]
}

# Marks a method as holding a breakpoint or not, and adds or removes the
# filter of its class. Returns 1 when the method gained a breakpoint.
# `classes`: the classes that define it, found here the first time.
proc ::tcldbg::syncMethod {key start end classes name body} {
    variable bpMethod
    variable meths
    set want [hasBp $key $start $end]
    if {$want && ![llength $classes]} {
        # The classes that define this method with this body.
        foreach cls [allClasses] {
            if {$name in [info class methods $cls -private]
                    && [lindex [info class definition $cls $name] end] eq $body} {
                lappend classes $cls
            }
        }
        set i [lsearch -exact -index 0 $meths($key) $start]
        if {$i >= 0} {
            lset meths($key) $i 2 $classes
        }
    }
    set gained 0
    foreach cls $classes {
        if {![info object isa class $cls]} {
            continue
        }
        if {$want} {
            if {![info exists bpMethod($cls,$name)]} {
                set gained 1
            }
            set bpMethod($cls,$name) 1
        } else {
            unset -nocomplain bpMethod($cls,$name)
        }
        set filters [info class filters $cls]
        set any 0
        foreach k [array names bpMethod] {
            if {[string equal -length [string length $cls,] $cls, $k]} {
                set any 1
                break
            }
        }
        if {$any} {
            if {"TclDbgArm" ni $filters} {
                oo::define $cls method TclDbgArm args {
                    if {[info exists ::tcldbg::bpName([lindex [self target] 1])]
                            && [::tcldbg::chainHasBp [self call] [lindex [self target] 1]]} {
                        ::tcldbg::ooEnter
                        try {
                            next {*}$args
                        } finally {
                            ::tcldbg::ooLeave
                        }
                    } else {
                        next {*}$args
                    }
                }
                oo::define $cls filter -append TclDbgArm
            }
        } elseif {"TclDbgArm" in $filters} {
            oo::define $cls filter {*}[lsearch -all -inline -not -exact $filters TclDbgArm]
            oo::define $cls deletemethod TclDbgArm
        }
    }
    # Method names with a breakpoint in some class (fast test in the filter).
    variable bpName
    array unset bpName
    foreach k [array names bpMethod] {
        set bpName([lindex [split $k ,] end]) 1
    }
    return $gained
}

# The call chain of a method call (`self call` in the filter) holds a method
# with a breakpoint: the method of the target class, or one that it reaches
# with `next` (superclass, mixin), whose calls do not go through the filter
# again.
proc ::tcldbg::chainHasBp {call name} {
    variable bpMethod
    foreach c [lindex $call 0] {
        lassign $c type n cls
        if {$type eq "method" && $n eq $name && [info exists bpMethod($cls,$n)]} {
            return 1
        }
    }
    return 0
}

proc ::tcldbg::ooEnter {} {
    variable ooDepth
    variable ooLevels
    incr ooDepth
    # Level of the method (the filter runs at the level of the method).
    lappend ooLevels [expr {[info level] - 1}]
    # Also inside a call that Step Over / Step Out runs untraced: as with
    # Continue, the method's own commands are traced, for its breakpoints,
    # and the calls it makes run untraced (see step).
    arm
}

proc ::tcldbg::ooLeave {} {
    variable ooDepth
    variable ooLevels
    variable stopped
    incr ooDepth -1
    set ooLevels [lrange $ooLevels 0 end-1]
    if {$stopped} {
        return
    }
    if {!$ooDepth} {
        updateArm
    } elseif {$::tcldbg::mode in {next stepOut}} {
        # Back in a method with a breakpoint that a call stepped over
        # reached: its own commands are traced again.
        arm
    }
}

# Breakpoints of a file changed: update its proc traces and the global trace.
proc ::tcldbg::refreshFile {key file} {
    variable bpFiles
    variable globalBp
    variable procs
    variable sticky
    variable stopped
    variable resume
    set n 0
    if {[info exists bpFiles($key)]} {
        if {![info exists ::tcldbg::itclScanned($key)]} {
            scanItclFile $key $file
        }
        set ranges [staticProcsOf $key $file]
        foreach line $bpFiles($key) {
            set inProc 0
            foreach r $ranges {
                if {$line > [lindex $r 0] && $line <= [lindex $r 1]} {
                    set inProc 1
                    break
                }
            }
            if {!$inProc} {
                incr n
            }
        }
    }
    set globalBp($key) $n
    set added {}
    if {[info exists procs($key)]} {
        foreach p $procs($key) {
            if {[syncProc $key {*}$p]} {
                lappend added [lindex $p 2]
            }
        }
    }
    variable meths
    if {[info exists meths($key)]} {
        foreach m $meths($key) {
            if {[syncMethod $key {*}$m]} {
                # A method that is running now: its filter call is over.
                lappend added [lindex $m 3]
            }
        }
    }
    if {$resume eq ""} {
        # Configuration phase: the program has not started.
        return
    }
    # A proc that is running now only gets its trace on its next call: trace
    # everything until the next stop.
    # ([info frame] also sees the procs below an event handler.)
    if {[llength $added]} {
        for {set i [info frame]} {$i > 0} {incr i -1} {
            set f [dict merge {cmd {}} [info frame $i]]
            if {([dict exists $f proc] && [dict get $f proc] in $added)
                    || ([dict exists $f method] && [dict get $f method] in $added)} {
                set sticky 1
                break
            }
        }
    }
    if {!$stopped} {
        updateArm
    }
}

# Calibration: records what step saw.
proc ::tcldbg::calibFrame {cmd d extra} {
    variable calib
    lappend calib $cmd $d
}

# Measures, on small traced procs, two values that depend on how Tcl nests
# frames and counts commands:
# - frameOff(0|1): the relative [info frame] number of the traced command
#   in step, when step is called by the trace (0) or by stepProc (1): one
#   below the number that finds the trace callback's eval frame.
# - dupGap: the [info cmdcount] gap that marks a repeated stepProc call for
#   the same command (see stepProc). The gap between the end of a call and
#   the test of the next one is fixed, and one more when a command ran in
#   between: tries gaps on two nested proc traces until each command is seen
#   once.
proc ::tcldbg::calibrate {} {
    variable calib
    variable dupGap
    variable lastCC
    variable mode
    variable frameOff
    variable light
    set saved $mode
    set mode calibrate
    set light 0
    proc ::tcldbg::calibProc {} { set a 1 }
    foreach extra {0 1} callback {::tcldbg::step ::tcldbg::stepProc} default {-3 -5} {
        trace add execution ::tcldbg::calibProc enterstep $callback
        set found 0
        for {set off 1} {$off <= 12} {incr off} {
            set frameOff($extra) -$off
            set calib {}
            set lastCC -1000000
            set dupGap -1000000
            ::tcldbg::calibProc
            set d [lindex $calib 1]
            if {[dict get $d type] eq "eval" && [string match "$callback *" [dict get $d cmd]]} {
                set found 1
                set frameOff($extra) [expr {-$off - 1}]
                break
            }
        }
        if {!$found} {
            set frameOff($extra) $default
        }
        trace remove execution ::tcldbg::calibProc enterstep $callback
    }
    rename ::tcldbg::calibProc {}

    proc ::tcldbg::calibInner {} { set a 1; set b 2; return }
    proc ::tcldbg::calibOuter {} { calibInner; set c 3; return }
    trace add execution ::tcldbg::calibInner enterstep ::tcldbg::stepProc
    trace add execution ::tcldbg::calibOuter enterstep ::tcldbg::stepProc
    set found -1
    for {set g 0} {$g <= 50} {incr g} {
        set dupGap $g
        set calib {}
        set lastCC -1000000
        calibOuter
        set seen {}
        foreach {c d} $calib {
            lappend seen $c
        }
        if {$seen eq {calibInner {set a 1} {set b 2} return {set c 3} return}} {
            set found $g
            break
        }
    }
    trace remove execution ::tcldbg::calibInner enterstep ::tcldbg::stepProc
    trace remove execution ::tcldbg::calibOuter enterstep ::tcldbg::stepProc
    rename ::tcldbg::calibInner {}
    rename ::tcldbg::calibOuter {}
    set mode $saved
    set calib {}
    set lastCC -1000000
    # -1: no filter (repeated calls then show as one more visit of the line).
    set dupGap $found
}
