# Constructors in detail; classes and objects defined in a proc.
oo::class create Same1 {
    constructor {} {
        set k same
    }
}
oo::class create Same2 {
    constructor {} {
        set k same      ;# BP same
    }
}
oo::class create Long {
    superclass Same1
    constructor {a \
                 b} {
        next
        set l [list $a \
            $b]
        if {[llength $l]} {
            set m 1     ;# BP nested
        }
        set n [my twice \
            2]
        set p 1
    }
    method twice {v} {
        return [expr {$v * 2}]
    }
    destructor {
        set q 1
    }
}
proc build {} {
    oo::class create InProc {
        constructor {} {
            set r 1     ;# BP procconstructor
        }
        self method make {} {
            set s 1     ;# BP procself
            return [my new]
        }
    }
    set o [InProc make]
    oo::objdefine $o method own {} {
        set t 1         ;# BP procobjdefine
    }
    return $o
}
# A forwarded method of the same name as a method with a breakpoint.
oo::class create Forwards {
    forward twin string length
}
oo::class create Twin {
    method twin {} {
        set u 1         ;# BP twin
    }
    method log args {
        next {*}$args
    }
    filter log
}
[Same1 new] destroy
[Same2 new] destroy
[Long new 1 2] destroy
[build] own
[Forwards new] twin abc
[Twin new] twin
puts "filters: [info class filters Twin]"
