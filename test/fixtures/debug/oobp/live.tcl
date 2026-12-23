# Runs until told to stop: breakpoints are added meanwhile.
source [file join [file dirname [info script]] live_lib.tcl]
oo::class create Live {
    mixin LiveBase
    constructor {} {
        set n 0         ;# BP constructor
    }
    destructor {
        set n 1         ;# BP destructor
    }
    method tick {} {
        set n 2         ;# BP method
    }
}
oo::define Live method defined {} {
    set n 3             ;# BP define
}
set one [Live new]
oo::objdefine $one method own {} {
    set n 4             ;# BP objdefine
}
proc beat {} {
    [set o [Live new]] destroy
    $::one tick
    $::one defined
    $::one own
    $::one other
    after 20 beat
}
puts ready
beat
after 20000 {set stop 1}
vwait stop
