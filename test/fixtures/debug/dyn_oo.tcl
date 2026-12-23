# Dynamic breakpoint fixture: TclOO method called repeatedly. Keep line numbers stable.
oo::class create Worker {
    variable n
    method run {} {
        set n 0
        while {1} {
            my tick
            after 2
        }
    }
    method tick {} {
        incr n
        set m $n
    }
}
Worker create w
w run
