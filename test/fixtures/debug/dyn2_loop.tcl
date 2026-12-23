# Dynamic breakpoints fixture: a slow loop; line numbers are used by the tests, keep them stable.
proc tick {i} {
    set sq [expr {$i * $i}]
    return $sq
}
proc other {i} {
    return [expr {$i + 1}]
}
set i 0
while {$i < 400} {
    tick $i
    other $i
    puts "iter $i"
    after 25
    incr i
}
puts "done"
