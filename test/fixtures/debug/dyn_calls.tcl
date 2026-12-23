# Dynamic breakpoint fixture: a proc called again and again. Keep line numbers stable.
proc step1 {i} {
    set a [expr {$i * 2}]
    return $a
}
set i 0
while {1} {
    step1 [incr i]
    after 2
}
