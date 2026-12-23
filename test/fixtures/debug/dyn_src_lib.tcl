# Dynamic breakpoint fixture: sourced by dyn_src.tcl. Keep line numbers stable.
proc runLoop {} {
    set i 0
    while {1} {
        incr i
        after 1
        set j $i
    }
}
