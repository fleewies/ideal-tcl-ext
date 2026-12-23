# Dynamic breakpoint fixture: top-level loop. Keep line numbers stable.
set i 0
while {1} {
    incr i
    after 1
    set j $i
}
