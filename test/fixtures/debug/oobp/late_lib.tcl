oo::class create LateClass {
    constructor {} {
        set n 0     ;# BP constructor
    }
    method hello {} {
        set x 1     ;# BP method
    }
}
oo::define LateClass method added {} {
    set x 2         ;# BP define
}
oo::define LateClass {
    method continued {a \
                      b} {
        set l [list $a \
            $b]
        set x 4     ;# BP continued
    }
}
proc lateProc {} {
    set x 3
}
