# Tcl/Tk debug agent: breakpoints, the request dispatcher and polling.
#
# Part of debugger/agent.tcl, which sources the files of debugger/agent/ in
# order (see "Modules" there) into the ::tcldbg namespace.

# ---------------------------------------------------------------- Requests

proc ::tcldbg::setBreakpoints {file specs} {
    variable bp
    variable bpHits
    variable bpFiles
    set key [fileKey $file]
    if {![info exists ::tcldbg::keyFile($key)]} {
        set ::tcldbg::keyFile($key) [file normalize $file]
    }
    array set old {}
    if {[info exists bpFiles($key)]} {
        foreach line $bpFiles($key) {
            set old($line) $bp($key,$line)
            unset -nocomplain bp($key,$line)
        }
    }
    set lines {}
    foreach spec $specs {
        lassign $spec line cond hitOp hitCount log
        set bp($key,$line) [list $cond $hitOp $hitCount $log]
        # VS Code sends all the breakpoints of the file when one changes:
        # the others keep their hit counts.
        if {![info exists old($line)] || $old($line) ne $bp($key,$line)} {
            set bpHits($key,$line) 0
        }
        # (Several breakpoints on a line: the last one counts.)
        if {$line ni $lines} {
            lappend lines $line
        }
    }
    foreach line [array names old] {
        if {![info exists bp($key,$line)]} {
            unset -nocomplain bpHits($key,$line)
        }
    }
    set had [info exists bpFiles($key)]
    if {[llength $lines]} {
        set bpFiles($key) $lines
    } else {
        unset -nocomplain bpFiles($key)
    }
    if {$had != [info exists bpFiles($key)]} {
        # A file outside the program's folders is its code while it holds
        # breakpoints.
        resetLibrary
    }
    refreshFile $key $file
    return [jarr $lines]
}

# Handles one request line. Returns 1 when the request resumes execution.
proc ::tcldbg::handle {line} {
    variable mode
    variable stepLevel
    variable stopped
    variable frames
    if {[catch {lassign $line id cmd} err] || ![string is integer -strict $id]} {
        return 0
    }
    set args [lrange $line 2 end]
    set level 0
    if {$stopped && [llength $frames]} {
        set level [dict get [lindex $frames 0] level]
    }
    set code [catch {
        switch -- $cmd {
            setbp {
                set body [setBreakpoints [lindex $args 0] [lindex $args 1]]
            }
            skipfiles {
                variable skipPatterns
                set skipPatterns {}
                foreach p [lindex $args 0] {
                    set p [string map {\\ /} $p]
                    if {$::tcl_platform(platform) eq "windows"} {
                        set p [string tolower $p]
                    }
                    lappend skipPatterns $p
                }
                resetLibrary
                set body null
            }
            coverage {
                set ::tcldbg::covFile [file normalize [lindex $args 0]]
                set body null
            }
            hotreload {
                set body [hotReload [lindex $args 0]]
            }
            userdirs {
                variable userDirs
                set userDirs [lmap d [lindex $args 0] {fileKey $d}]
                resetLibrary
                set body null
            }
            exceptions {
                set body [setErrorFilters [lindex $args 0]]
            }
            datainfo {
                lassign $args frameId scope name
                set body [dataInfo {*}[target $frameId $scope $name]]
            }
            setdata {
                set body [setDataBreakpoints [lindex $args 0]]
            }
            run {
                if {[lindex $args 0]} {
                    set mode entry
                } else {
                    set mode run
                }
                set body null
                set ::tcldbg::resume go
            }
            continue { set mode run; set body null }
            restart {
                # Restart Frame: after the resume, stopWith runs the call
                # again and ends the old one with its result.
                set lv [levelOf [lindex $args 0]]
                if {$lv < 1} {
                    error "Only a proc or method call can be restarted, not top-level code"
                }
                set ::tcldbg::restart [list $lv [uplevel #$lv {info level 0}]]
                set mode stepIn
                set body null
            }
            next {
                set mode next
                set stepLevel $level
                set ::tcldbg::stepDepth $::tcldbg::stopDepth
                set body null
            }
            stepIn { set mode stepIn; set body null }
            stepOut {
                set mode stepOut
                set stepLevel $level
                set ::tcldbg::stepDepth $::tcldbg::stopDepth
                set body null
            }
            pause {
                if {!$stopped} {
                    set mode pause
                    arm
                }
                set body null
            }
            stack { set body [stackJson] }
            vars {
                lassign $args frameId scope
                set ns {}
                if {$scope eq "object"} {
                    set ns [string range [lindex [target $frameId object x] 1] 0 end-3]
                }
                set body [varsAt [levelOf $frameId] $scope $ns]
            }
            children {
                lassign $args frameId scope name path start count
                if {$start eq ""} {
                    set start 0
                }
                if {$count eq "" || $count <= 0} {
                    set count 1000
                }
                lassign [target $frameId $scope $name] lv name
                set body [childrenAt $lv $name $path $start $count]
            }
            setpath {
                lassign $args frameId scope name path value
                lassign [target $frameId $scope $name] lv name
                set body [jobj value s [setPath $lv $name $path $value]]
            }
            eval {
                lassign $args frameId expr context
                set body [evaluate [levelOf $frameId] $expr $context]
            }
            setvar {
                lassign $args frameId scope name value
                lassign [target $frameId $scope $name] lv name
                set v [uplevel #$lv [list set $name $value]]
                set body [jobj value s $v]
            }
            tktree {
                set body [tkTree [lindex $args 0]]
            }
            tkinfo {
                set body [tkInfo [lindex $args 0] [lindex $args 1]]
            }
            tkhighlight {
                set body [tkHighlight [lindex $args 0] [lindex $args 1]]
            }
            tkconfigure {
                set body [tkConfigure {*}[lrange $args 0 3]]
            }
            terminate {
                # Databases closed before the answer: the adapter ends the
                # process once it has it.
                variable exiting
                set exiting 1
                catch sqlClose
                reply $id 1 null
                quit 0
            }
            default { error "unknown command $cmd" }
        }
    } result]
    updateLight
    if {$code == 1} {
        reply $id 0 $result
        return 0
    }
    reply $id 1 $body
    return [expr {$stopped && $cmd in {continue next stepIn stepOut restart}}]
}

# Reads pending requests while the program runs (non-blocking).
proc ::tcldbg::poll {} {
    variable sock
    variable polling
    if {$sock eq "" || $polling} return
    set polling 1
    try {
        pollLines
    } finally {
        set polling 0
    }
}

proc ::tcldbg::pollLines {} {
    variable sock
    while {1} {
        if {[catch {gets $sock line} n]} {
            set sock {}
            quit 1
        }
        if {$n < 0} {
            if {[eof $sock]} {
                # Adapter closed the connection: end the debuggee.
                quit 1
            }
            return
        }
        handle $line
    }
}

# Blocks on the socket until a request resumes execution.
proc ::tcldbg::waitResume {} {
    variable sock
    chan configure $sock -blocking 1
    try {
        while {1} {
            if {[gets $sock line] < 0} {
                quit 1
            }
            if {[handle $line]} {
                break
            }
        }
    } finally {
        if {$sock ne ""} {
            chan configure $sock -blocking 0
        }
    }
}

# Called by step every 200 traced commands: reads pending requests.
proc ::tcldbg::tick {} {
    variable counter 0
    variable exiting
    variable stopped
    # (Not while stopped: a stop on an error runs in a variable trace, where
    # the global trace still sees the agent's commands; waitResume reads the
    # requests then.)
    if {!$exiting && !$stopped} {
        poll
    }
}

# Command limit: the parent interpreter calls this every 10000 commands of
# the program, traced or not (the limit is checked by the bytecode engine
# itself, at no measurable cost). Reading requests here lets Pause and
# breakpoint changes take effect within milliseconds, even in a loop that
# runs untraced.
proc ::tcldbg::onLimit {} {
    variable stopped
    variable exiting
    variable resume
    if {!$stopped && !$exiting && $resume ne ""} {
        poll
    }
}

# Delete trace of the kick aliases (see the limit callback in "Bootstrap").
proc ::tcldbg::onKick {old new op} {
    kickAlias [expr {[string match *0 $old] ? 1 : 0}]
    onLimit
    ::tcldbg::relimit [info cmdcount]
}

# Leave trace of `interp`. With a command limit, Tcl gives a new child
# interpreter the command limit of its parent, with a value of 0 and no
# callback (InheritLimitsFromParent in tclInterp.c). Since the program runs
# under the agent's limit, every interpreter it creates would fail with
# "command count limit exceeded" after a few commands. So the limit of each
# interpreter the program creates is removed, as without the debugger.
#
# The interpreters the program creates are also watched for SQLite
# connections (see "SQLite databases"), with or without a command limit.
proc ::tcldbg::onInterp {cmd code result op} {
    set sub [lindex $cmd 1]
    if {$code == 0 && [string length $sub] > 1
            && [string equal -length [string length $sub] $sub create]} {
        variable limited
        if {$limited} {
            catch {interp limit $result commands -value {}}
            catch {interp limit $result time -seconds {} -milliseconds {}}
        }
        if {$::tcldbg::covOn} {
            # (A proc copied there with its markers, see coverage.tcl.)
            catch {interp eval $result {namespace eval ::tcldbg {}}}
        }
        sqlWatch $result
    }
}

proc ::tcldbg::kickAlias {n} {
    interp alias {} ::tcldbg::kick$n {} ::tcldbg::noop
    trace add command ::tcldbg::kick$n delete ::tcldbg::onKick
}
