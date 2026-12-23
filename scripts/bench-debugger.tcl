# Measures the debugger's overhead on a script.
#
# Usage: tclsh scripts/bench-debugger.tcl ?script? ?breakpointLine?
#   default script: test/fixtures/debug/bench.tcl
#
# Runs the script once without the debugger, then under debugger/agent.tcl
# (acting as the debug adapter: sets the breakpoint, continues at each stop)
# and prints both times.

set root [file dirname [file dirname [file normalize [info script]]]]
set script [file normalize [lindex [concat $argv [list [file join $root test fixtures debug bench.tcl]]] 0]]
set bpLine [lindex $argv 1]
set agent [file join $root debugger agent.tcl]

proc accept {s addr port} {
    chan configure $s -buffering line -translation lf -encoding utf-8
    chan event $s readable [list onLine $s]
}

proc onLine {s} {
    if {[gets $s line] < 0} {
        if {[eof $s]} {
            close $s
            set ::done 1
        }
        return
    }
    if {[string match {*"event":"ready"*} $line]} {
        set bps {}
        if {$::bpLine ne ""} {
            set bps [list [list $::bpLine {}]]
        }
        puts $s [list 1 setbp $::script $bps]
        set ::t0 [clock microseconds]
        puts $s [list 2 run 0]
    } elseif {[string match {*"event":"stopped"*} $line]} {
        incr ::stops
        puts $s [list 3 continue]
    } elseif {[string match {*"event":"exited"*} $line]} {
        set ::t1 [clock microseconds]
    }
}

set t [lindex [time {exec [info nameofexecutable] $script}] 0]
puts [format "without debugger: %.3f s" [expr {$t / 1e6}]]

set ::stops 0
set srv [socket -server accept -myaddr 127.0.0.1 0]
exec [info nameofexecutable] $agent [lindex [chan configure $srv -sockname] 2] $script &
vwait ::done
puts [format "with debugger:    %.3f s (breakpoint: %s, stops: %d)" \
    [expr {($::t1 - $::t0) / 1e6}] [expr {$bpLine eq "" ? "none" : "line $bpLine"}] $::stops]
