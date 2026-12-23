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
proc lateProc {} {
    set x 3
}
