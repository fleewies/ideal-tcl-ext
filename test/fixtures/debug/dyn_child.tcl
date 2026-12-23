# Dynamic breakpoint fixture: loop in a child interpreter. Keep line numbers stable.
interp create c
c eval {
    set i 0
    while {1} {
        incr i
        after 1
        set j $i
    }
}
