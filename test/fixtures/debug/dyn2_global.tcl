# Dynamic breakpoint on a top-level line inside a loop; line numbers are used by the tests.
set total 0
for {set i 0} {$i < 400} {incr i} {
    set total [expr {$total + $i}]
    puts "g $i"
    after 25
}
