# Debugger fixture for linked variables: line numbers are used by the tests.
set counter 10
array set stats {hits 0}
proc bump {varName} {
    upvar 1 $varName v
    incr v
}
proc outer {} {
    set total 1
    inner
    return $total
}
proc inner {} {
    upvar 1 total t
    upvar #0 counter c
    upvar #0 stats(hits) h
    global stats
    set t [expr {$t + 1}]
    return $t
}
namespace eval ::app {
    variable level 0
    proc setLevel {n} {
        variable level
        set level $n
    }
}
bump counter
set result [outer]
::app::setLevel 7
puts "counter=$counter result=$result level=$::app::level hits=$stats(hits)"
