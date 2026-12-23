# Debugger fixture: line numbers are used by the tests, keep them stable.
set greeting "hello"
array set colors {red 1 green 2}
proc double {x} {
    set y [expr {$x * 2}]
    return $y
}
set total 0
foreach n {1 2 3} {
    incr total [double $n]
}
puts "total=$total"
namespace eval ::app {
    variable count 0
    proc bump {} {
        variable count
        incr count
        return $count
    }
}
::app::bump
puts stderr "done"
