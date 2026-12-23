# Dynamic breakpoint fixture: event loop callbacks. Keep line numbers stable.
set n 0
proc tick {} {
    global n
    incr n
    set m $n
    after 5 tick
}
tick
vwait forever
