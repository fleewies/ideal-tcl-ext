# Coverage fixture: a loop of 900,000 commands (time of a coverage run).
proc f {n} {
    set t 0
    for {set i 0} {$i < $n} {incr i} {
        set x [expr {$i % 7}]
        incr t $x
    }
    return $t
}
puts "loop=[f 300000]"
