# Dynamic breakpoint fixture: loop in a proc. Keep line numbers stable.
proc worker {} {
    set i 0
    while {1} {
        incr i
        after 1
        set j $i
    }
}
worker
