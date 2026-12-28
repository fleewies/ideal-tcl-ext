# Tcl/Tk debug agent for the VS Code Tcl/Tk extension.
#
# Usage: tclsh agent.tcl <port> <script> ?arg ...?
#        wish  agent.tcl <port> <script> ?arg ...?
#
# Connects to the debug adapter on 127.0.0.1:<port>, then runs <script>.
# Breakpoints and stepping use `enterstep` execution traces, which make every
# traced command run a Tcl callback (50 to 100 times slower). So the agent
# only traces what it needs (see agent/scope.tcl): while the program
# runs freely, only the procs that hold a breakpoint are traced, and the rest
# of the program, including the Tcl / Tk library, runs at full speed.
#
# Adapter -> agent: one Tcl list per line: <id> <command> ?arg ...?
# Agent -> adapter: one JSON object per line:
#   {"type":"response","id":N,"ok":true|false,"body":...|"message":"..."}
#   {"type":"event","event":"stopped|output|exited|ready", ...}
#
# Requires Tcl 8.6.
#
# The program runs in a child interpreter, with the agent: the parent (the
# main interpreter of tclsh / wish) only sets a command count limit on it,
# whose callback lets the agent read requests every few thousand commands,
# even in a loop that is not traced (see "Command limit" in
# agent/requests.tcl). Without a child interpreter (or under Tk if Tk cannot
# be loaded in it), everything runs in the main interpreter as before.

# ---------------------------------------------------------------- Bootstrap

if {![info exists ::tcldbgChild]} {
    set ::tcldbgChild 0
    if {![catch {
        set u [interp create]
        $u eval [list set ::tcldbgChild 1]
        # Tk reads argv0 (application name) and argv (its options) when it is
        # loaded: give it the program's name and no options.
        $u eval [list set ::argv0 [file normalize [lindex $argv 1]]]
        $u eval {set ::argv {}; set ::argc 0; set ::tcl_interactive 0}
        if {[info commands ::tk] ne ""} {
            load {} Tk $u
            wm withdraw .
            if {[info commands ::console] ne ""} {
                interp alias $u ::console {} ::console
            }
        }
    }]} {
        # Limit callback. Code evaluated in the child here would replace its
        # interpreter result, which the command that just ended may still
        # need. So it deletes an alias of the child instead: the child's
        # command delete trace runs ::tcldbg::onLimit, and Tcl saves and
        # restores the interpreter state around command traces. The child
        # then creates the other alias (kick0 / kick1 alternate).
        set ::tcldbgKick 0
        # Time slice: the agent looks at its requests every 50 ms of the
        # program's run, however slow its commands are (a loop that sleeps,
        # waits for a database or a socket runs a few commands a second, so
        # a command count alone would take minutes). The time limit is
        # checked every 10 commands; the command limit stays as the cheap
        # check for fast code (see the granularity below).
        # Not while the global step trace is on (see arm): step reads the
        # requests itself then, and the check would only slow the program.
        set ::tcldbgTimeOn 1
        proc ::tcldbgSlice {u {ms 50}} {
            if {!$::tcldbgTimeOn} {
                interp limit $u time -seconds {} -milliseconds {}
                return
            }
            set t [expr {[clock milliseconds] + $ms}]
            interp limit $u time -seconds [expr {$t / 1000}] -milliseconds [expr {$t % 1000}]
        }
        proc ::tcldbgOnLimit {u} {
            # Always raise the limits first: an exceeded limit stops the
            # program, also the delete trace below. With room for the agent's
            # own commands and time (a request can run tens of thousands of
            # commands): tcldbgRelimit then sets the real next checks.
            # (Before the first kick alias exists, at startup, nothing calls
            # tcldbgRelimit: the room is just a step.)
            set v [interp limit $u commands -value]
            interp limit $u commands -value [expr {$v + 1010000}]
            ::tcldbgSlice $u 60000
            if {![catch {interp alias $u ::tcldbg::kick$::tcldbgKick {}}]} {
                set ::tcldbgKick [expr {1 - $::tcldbgKick}]
            } else {
                interp limit $u commands -value [expr {$v + 10000}]
                ::tcldbgSlice $u
            }
        }
        # Called by the child after it handled a kick (see onKick): the
        # commands it ran meanwhile (reading requests, setting breakpoints)
        # must not use up the room left before the next check.
        proc ::tcldbgRelimit {u n} {
            interp limit $u commands -value [expr {$n + 10000}]
            ::tcldbgSlice $u
        }
        interp alias $u ::tcldbg::relimit {} ::tcldbgRelimit $u
        proc ::tcldbgTimeSlice {u on} {
            set ::tcldbgTimeOn $on
            ::tcldbgSlice $u
        }
        interp alias $u ::tcldbg::timeslice {} ::tcldbgTimeSlice $u
        $u eval [list set ::argv $argv]
        $u eval [list set ::argc [llength $argv]]
        interp limit $u commands -granularity 50 -command [list ::tcldbgOnLimit $u] \
            -value [expr {[$u eval {info cmdcount}] + 10000}]
        interp limit $u time -granularity 10 -command [list ::tcldbgOnLimit $u]
        ::tcldbgSlice $u 60000
        set code [catch {$u eval [list source [info script]]} err]
        if {$code == 1} {
            puts stderr $err
            exit 1
        }
        exit 0
    }
    catch {interp delete $u}
}

namespace eval ::tcldbg {
    # Frames are read as [dict merge {cmd {}} [info frame n]]: frames of
    # precompiled code (tbcload, TclPro bytecode) have no `cmd` key.
    variable sock {}
    variable agentFile [file normalize [info script]]
    # The agent's own files, and their fileKeys / tails (set by Main): their
    # frames are hidden from the program's stack, stepping and errors.
    variable agentFiles [list $agentFile]
    variable agentKeys {}
    variable agentTails {}
    variable script {}
    # Encoding of the main script ("": the system encoding), and of the files
    # that the program sources with an encoding: srcEnc(<fileKey>).
    variable scriptEnc utf-8
    variable srcEnc
    array set srcEnc {}
    variable scriptKey {}
    # Run state: mode is run, stepIn, next, stepOut, pause or entry.
    variable mode run
    variable stepLevel 0
    # stepMethod: the methods ("<class> <method>") at the level stopped at,
    # the one stopped in first, then those that called it with `next`.
    variable stepMethod {}
    variable nextMethod {}
    # Script depth of the stop that Step Over / Step Out start from, and of
    # the last stop (see resolveFrame).
    variable stepDepth 0
    variable stopDepth 0
    # Cache of scriptLine: {command text, script command, line} -> offset.
    variable scriptAt
    array set scriptAt {}
    # Breakpoints: bp(<fileKey>,<line>) -> {condition hitOp hitCount
    # logMessage} (condition "" = always, hitOp "" = every hit, logMessage
    # "" = stop, else a logpoint). bpHits(<fileKey>,<line>): times hit.
    variable bp
    array set bp {}
    variable bpHits
    array set bpHits {}
    # Data breakpoints (variable traces), by id (the dataId of VS Code):
    # dataBp(<id>) -> {level name ops cond hitOp hitCount}, level -1 for a
    # global or namespace variable. dataHits(<id>): times hit.
    # dataLocal(<n>): local variable offered by `datainfo`, {level name proc}.
    variable dataBp
    array set dataBp {}
    variable dataHits
    array set dataHits {}
    variable dataLocal
    array set dataLocal {}
    variable dataSeq 0
    # Data breakpoint hit where Tcl has no frame for the command yet (see
    # dataHit): the extra fields of the stop on the next command.
    variable dataPending {}
    variable bpFiles
    array set bpFiles {}
    # Per-level line visit tracking (see newVisit).
    variable visit
    array set visit {}
    variable prevLevel 0
    variable prevCmd {}
    # Frames of the current stop: list of dicts {level file line name}.
    variable frames {}
    variable stopped 0
    variable resume {}
    variable keyCache
    array set keyCache {}
    variable counter 0
    # fileKey -> 1 when the file belongs to the Tcl / Tk library (not stepped).
    variable libKey
    array set libKey {}
    # userDirs: fileKeys of the program's folders ("just my code"), or empty.
    variable userDirs {}
    # skip: {command level} while stepping over library code, see skipLibrary.
    variable skip {}
    variable lastUser {}
    # ooLevels: levels of the running methods with breakpoints (ooEnter).
    variable ooLevels {}
    # errLoc(<proc>,<first line>,<command>): location of an error (checkError).
    variable errLoc
    array set errLoc {}
    # {<traced command> <its name> <enter callback>} while step traces wait
    # to be removed, and those traces {<name> <callback>} (dropTrace).
    variable late {}
    variable lateDrops {}
    # The command of the last stop in a proc trace (see step).
    variable again {}
    # alive(<proc>): names that keep its command (see onProc).
    variable alive
    array set alive {}
    # errPlace(<fileKey>,<command>): same in the top-level code of a sourced
    # file (placeInFile).
    variable errPlace
    array set errPlace {}
    # See onErrorInfo.
    variable busy 0
    # Restart Frame: {level command} to run again after the resume.
    variable restart {}
    variable restartSkip {}
    # See upleveled.
    variable stepCtx {}
    variable exiting 0
    # Tracing scope (see "Tracing scope").
    # armed: 1 while the interpreter-wide step trace is on.
    variable armed 0
    # sticky: keep the global trace on until the next stop.
    variable sticky 0
    # procs(<fileKey>): list of {start end qualifiedName} of the procs defined
    # in that file (runtime definitions).
    variable procs
    array set procs {}
    # staticProcs(<fileKey>): list of {start end} proc bodies found by reading
    # the file; breakpoints outside them need the global trace.
    variable staticProcs
    array set staticProcs {}
    # globalBp(<fileKey>): number of breakpoints outside proc bodies.
    variable globalBp
    array set globalBp {}
    # rawKey(<file as given by info frame>): fileKey, or "" for library files.
    variable rawKey
    array set rawKey {}
    # Duplicate callback filter (several step traces can see the same command).
    variable lastCC -1000000
    variable dupGap -1
    variable calib {}
    variable light 0
    variable lastFile {}
    variable lastKey {}
    # frameOff(0|1): relative [info frame] number of the traced command in
    # step, when called by the trace (0) or by stepProc (1).
    variable frameOff
    array set frameOff {0 -3 1 -5}
    # limited: 1 when the parent interpreter calls onLimit (see "Command limit").
    variable limited $::tcldbgChild
    # (Not a variable of the program: the Globals scope would show it.)
    unset ::tcldbgChild
    # polling: 1 while poll reads requests (onLimit can run inside poll).
    variable polling 0
    # procAt(<qualified name>): {fileKey file start end} of a user proc.
    variable procAt
    array set procAt {}
    # Error stops (see "Errors"): errFilters holds uncaught and / or raised.
    variable errFilters {}
    # errorInfo of the error the program stopped on (its later updates, as
    # the error unwinds, are the same error).
    variable errStopped {}
    # Caches: fileLines(<fileKey>) lines of a file, chunks(<fileKey>) line
    # ranges of its top-level commands, caught(<key,line,cmd>) results.
    variable fileLines
    array set fileLines {}
    variable chunks
    array set chunks {}
    variable caught
    array set caught {}
}

# ---------------------------------------------------------------- Modules

# The agent's code, by topic, in debugger/agent/. They are sourced at the
# global level, as when they were one file, and added to agentFiles: their
# frames are the agent's, never the program's.
apply {{} {
    variable agentFile
    variable agentFiles
    set dir [file join [file dirname $agentFile] agent]
    foreach m {protocol paths variables requests scope tcloo stepping databp errors tkinspector sqlite itcl hotreload coverage} {
        set f [file join $dir $m.tcl]
        lappend agentFiles $f
        uplevel #0 [list source $f]
    }
} ::tcldbg}

# ---------------------------------------------------------------- Main

proc ::tcldbg::onExit {cmd op} {
    variable exiting
    set exiting 1
    catch {flush stdout}
    catch {flush stderr}
    set code [lindex $cmd 1]
    if {$code eq ""} {
        set code 0
    }
    if {$::tcldbg::covFile ne ""} {
        if {[catch {covWrite} err]} {
            puts stderr "Tcl coverage: $err"
        }
    }
    event exited exitCode n $code
    # The adapter answers each message with an empty line (see agent.ts). A
    # process that exits with such data unread resets the connection, and the
    # adapter may then lose the last messages (error trace, databases closed,
    # this event). So the agent closes its side and reads until the adapter
    # closes its own (at most half a second).
    variable sock
    if {$sock ne ""} {
        set s $sock
        set sock {}
        catch {
            # (Blocking: what is still queued is sent first.)
            chan configure $s -blocking 1
            chan close $s write
            chan configure $s -blocking 0
            set end [expr {[clock milliseconds] + 500}]
            while {[clock milliseconds] < $end} {
                read $s
                if {[eof $s]} {
                    break
                }
                after 5
            }
        }
    }
}

proc ::tcldbg::main {} {
    variable script
    variable scriptEnc
    if {$scriptEnc eq ""} {
        uplevel #0 [list source $script]
    } else {
        uplevel #0 [list source -encoding $scriptEnc $script]
    }
    # Run Tk's event loop until the main window is closed (the agent exits
    # when main returns).
    if {[info commands ::winfo] ne "" && [winfo exists .]} {
        tkwait window .
    }
}

proc ::tcldbg::start {argv} {
    variable sock
    variable script
    set port [lindex $argv 0]
    set script [file normalize [lindex $argv 1]]
    set sock [socket 127.0.0.1 $port]
    chan configure $sock -encoding utf-8 -translation lf -buffering line -blocking 1

    set ::argv0 $script
    set ::argv [lrange $argv 2 end]
    set ::argc [llength $::argv]
    info script $script

    event ready patchlevel s [info patchlevel] pid n [pid]
    # Configuration phase: breakpoints until `run`.
    while {[info exists ::tcldbg::resume] && $::tcldbg::resume eq ""} {
        if {[gets $sock line] < 0} {
            exit 1
        }
        handle $line
    }
    chan configure $sock -blocking 0
    chan event $sock readable ::tcldbg::poll

    captureOutput
    if {$::tcldbg::limited} {
        kickAlias 0
        # From now on the agent looks at its requests every 50 ms.
        ::tcldbg::relimit [info cmdcount]
    }
    trace add execution ::interp leave ::tcldbg::onInterp
    sqlWatch {}
    trace add execution exit enter ::tcldbg::onExit
    calibrate
    foreach c {::source ::open} {
        trace add execution $c enter ::tcldbg::onRead
    }
    if {$::tcldbg::covFile ne ""} {
        # Coverage run (see agent/coverage.tcl): no breakpoints, no stops.
        covStart
    } else {
        trace add execution ::proc leave ::tcldbg::onProc
        foreach c {::oo::define ::oo::objdefine} {
            trace add execution $c {enter leave} ::tcldbg::onDefine
        }
        foreach c {method constructor destructor} {
            trace add execution ::oo::define::$c leave {::tcldbg::onMethod class}
        }
        trace add execution ::oo::objdefine::method leave {::tcldbg::onMethod object}
        trace add execution ::oo::define::renamemethod leave ::tcldbg::onRename
        trace add execution ::oo::copy leave ::tcldbg::onCopy
        updateArm
        warmErrors
    }
    if {[catch {main} err opts]} {
        set info [dict get $opts -errorinfo]
        # Drop the agent's own frames from the error trace (from its
        # `source` of the script).
        set i [string last "\n    invoked from within\n\"source " $info]
        if {$i >= 0} {
            set info [string range $info 0 $i-1]
        }
        puts stderr $info
        exit 1
    }
    exit 0
}

apply {{} {
    variable agentFiles
    foreach f $agentFiles {
        dict set ::tcldbg::agentKeys [fileKey $f] 1
        dict set ::tcldbg::agentTails [file tail $f] 1
    }
} ::tcldbg}
::tcldbg::start $argv
