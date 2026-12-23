# Debugger fixture (data breakpoints): line numbers are used by the tests, keep them stable.
set counter 0
array set cfg {mode fast level 1}
namespace eval ::app { variable state idle }
proc work {n} {
    global counter
    set acc 0
    for {set i 1} {$i <= $n} {incr i} {
        set acc [expr {$acc + $i}]
        incr counter
    }
    set ::cfg(level) 2
    set ::app::state busy
    return $acc
}
puts "acc=[work 3]"
set cfg(mode) slow
unset counter
set counter 10
puts "state=$::app::state counter=$counter"
