namespace eval ::heavy {}
proc ::heavy::crunch {n} {
    set s 0
    for {set i 0} {$i < $n} {incr i} { set s [expr {($s + $i) % 1000003}] }
    return $s
}
