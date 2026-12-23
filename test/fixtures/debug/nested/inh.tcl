# Debugger fixture: line numbers are used by the tests, keep them stable.
set dir [file dirname [info script]]
source [file join $dir base.tcl]
oo::class create Derived {
    superclass Base
    method run {} {
        set a 1
        set r [next]
        set b 2
        my Helper
        set c 3
    }
}
oo::class create Mix {
    method Helper {} {
        set h 1
        set h2 [next]
        set h3 3
    }
}
oo::define Derived mixin Mix
proc go {} {
    set o [Derived new]
    $o run
    set e 5
}
go
puts end
