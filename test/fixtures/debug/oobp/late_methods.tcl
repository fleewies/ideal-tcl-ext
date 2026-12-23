oo::define LateClass method hello {} {
    set x 1         ;# BP method
}
oo::define LateClass {
    method added {} {
        set x 2     ;# BP define
    }
}
oo::define LateClass method continued {a b} {
    set x 4
}
