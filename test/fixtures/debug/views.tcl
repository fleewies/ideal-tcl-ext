# Debugger fixture: line numbers are used by the tests, keep them stable.
oo::class create Counter {
    variable count history
    constructor {start} { set count $start; set history {} }
    method incr {by {note ""}} {
        set count [expr {$count + $by}]
        lappend history $by
        return $count
    }
}
set big {}
for {set i 0} {$i < 5000} {incr i} { lappend big $i }
set bigDict [dict create]
for {set i 0} {$i < 2500} {incr i} { dict set bigDict k$i $i }
proc fact {n} {
    if {$n <= 1} { return 1 }
    return [expr {$n * [fact [expr {$n - 1}]]}]
}
fact 3
set c [Counter new 10]
$c incr 5 "a note"
puts "count [$c incr 0]"
