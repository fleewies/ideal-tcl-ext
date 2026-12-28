# Tcl/Tk debug agent: itcl methods.
#
# Part of debugger/agent.tcl, which sources the files of debugger/agent/ in
# order (see "Modules" there) into the ::tcldbg namespace.

# ---------------------------------------------------------------- itcl methods
#
# An itcl method has no command a trace could be put on, and its frame in
# [info frame] has no file: `type proc`, a line counted from the start of
# its body, no proc name. So the methods of the files that hold breakpoints
# are found by reading the file (itclAt), and a frame like that is matched
# to its method by its class (`info class`) and its name, at its level.
# Breakpoints in methods need the global trace (they count as outside procs).

namespace eval ::tcldbg {
    # itclAt(<class>::<method>): {fileKey file line} (line of the start of the body).
    variable itclAt
    array set itclAt {}
    variable itclScanned
    array set itclScanned {}
}

# The itcl methods defined in a script: list of {class method line}.
proc ::tcldbg::scanItcl {text first ns {cls {}}} {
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
        set w [lindex $cmd 0]
        set at [bodyLine $cmd $start]
        if {$cls eq ""} {
            if {$w in {itcl::class ::itcl::class} && $len == 3} {
                lappend out {*}[scanItcl [lindex $cmd 2] $at [qualify $ns [lindex $cmd 1]] [qualify $ns [lindex $cmd 1]]]
            } elseif {$w in {namespace ::namespace} && [lindex $cmd 1] eq "eval" && $len >= 4} {
                lappend out {*}[scanItcl [lindex $cmd end] $at [qualify $ns [lindex $cmd 2]]]
            } elseif {$w in {itcl::body ::itcl::body} && $len == 4} {
                set q [qualify $ns [lindex $cmd 1]]
                lappend out [list [namespace qualifiers $q] [namespace tail $q] $at]
            } else {
                # Any other command (`if`, `catch`...): its scripts, when
                # they define classes.
                foreach word [lrange $cmd 1 end] {
                    set i [string first $word $cmd]
                    if {[string first itcl:: $word] >= 0 && $i > 0} {
                        lappend out {*}[scanItcl $word \
                            [expr {$start + [regexp -all \n [string range $cmd 0 $i-1]]}] $ns]
                    }
                }
            }
        } else {
            if {$w in {public protected private}} {
                set cmd [lrange $cmd 1 end]
                set w [lindex $cmd 0]
                incr len -1
            }
            if {$w eq "method" && $len == 4} {
                lappend out [list $cls [lindex $cmd 1] $at]
            } elseif {$w eq "constructor" && ($len == 3 || $len == 4)} {
                lappend out [list $cls constructor $at]
            } elseif {$w eq "destructor" && $len == 2} {
                lappend out [list $cls destructor $at]
            }
        }
    }
    return $out
}

# Line of the opening brace of the last word of `cmd` (which starts on `start`).
proc ::tcldbg::bodyLine {cmd start} {
    set body [lindex $cmd end]
    set i [string last $body $cmd]
    if {$i < 1} {
        return $start
    }
    return [expr {$start + [regexp -all \n [string range $cmd 0 $i-1]]}]
}

# Reads the itcl methods of a file that holds breakpoints (once per text).
proc ::tcldbg::scanItclFile {key file} {
    variable itclAt
    variable itclScanned
    set text {}
    catch {
        set f [openSource $file]
        try {
            set text [read $f]
        } finally {
            close $f
        }
    }
    if {[string first itcl $text] < 0} {
        set itclScanned($key) 1
        return
    }
    set itclScanned($key) 1
    foreach k [array names itclAt] {
        if {[lindex $itclAt($k) 0] eq $key} {
            unset itclAt($k)
        }
    }
    catch {
        foreach m [scanItcl $text 1 ::] {
            lassign $m cls method line
            set itclAt($cls\::$method) [list $key $file $line]
        }
    }
}

# {file line name} of the itcl method running at absolute level `abs` for a
# command at line `dline` of its body, or {}.
proc ::tcldbg::itclFrame {abs d} {
    variable itclAt
    if {![array size itclAt] || $abs < 1} {
        return {}
    }
    set dline [dict get $d line]
    if {[dict exists $d class] && [dict exists $d method]} {
        # itcl 4: the frame names its class and method.
        set cls [dict get $d class]
        set name [dict get $d method]
    } elseif {[dict exists $d method] || [dict exists $d proc] || [catch {uplevel #$abs {info class}} cls]} {
        return {}
    } else {
        set name [lindex [info level $abs] 0]
    }
    foreach cand [list $cls\::$name] {
        if {[info exists itclAt($cand)]} {
            lassign $itclAt($cand) key file start
            return [list $file [expr {$start + $dline - 1}] "$cls $name"]
        }
    }
    return {}
}
