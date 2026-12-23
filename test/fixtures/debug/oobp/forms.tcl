# Breakpoints in TclOO code: one marked line per way to define it.
oo::class create Base {
    variable log
    constructor {} {
        set log {}  ;# BP constructor
    }
    destructor {
        set gone 1  ;# BP destructor
    }
    method plain {} {
        set x 1     ;# BP method
    }
    method chained {} {
        set x 2     ;# BP next
    }
    method Hidden {} {
        set x 3     ;# BP my
    }
    method callHidden {} {
        my Hidden
    }
    method unknown {name args} {
        set x 4     ;# BP unknown
    }
}
oo::class create Child {
    superclass Base
    constructor {} {
        next
    }
    method chained {} {
        next
    }
}

oo::class create Logger {
    method around {args} {
        set x 5     ;# BP filter
        next {*}$args
    }
    method mixed {} {
        set x 6     ;# BP mixin
    }
}
oo::class create Filtered {
    mixin Logger
    filter around
    method work {} {
        set x 7     ;# BP filtered
    }
}
# The filter is declared after the methods.
oo::class create FilterLast {
    method work {} {
        set x 8     ;# BP filterlast
    }
    method pass {args} {
        next {*}$args
    }
    filter pass
}

oo::class create Later {}
oo::define Later method single {} {
    set x 9         ;# BP define
}
oo::define Later {
    method script {} {
        set x 10    ;# BP definescript
    }
}
oo::define Later self method onClass {} {
    set x 11        ;# BP self
}

set obj [Later new]
oo::objdefine $obj method own {} {
    set x 12        ;# BP objdefine
}
oo::objdefine $obj {
    method ownScript {} {
        set x 13    ;# BP objdefinescript
    }
}

# Defined, then renamed or copied.
oo::class create Renamed {
    method before {} {
        set x 14    ;# BP renamemethod
    }
}
oo::define Renamed renamemethod before after
oo::class create Original {
    method copied {} {
        set x 15    ;# BP copy
    }
}
oo::copy Original Copy

namespace eval ::ns {
    oo::class create Inside {
        method inNs {} {
            set x 16    ;# BP namespace
        }
    }
}
proc makeClass {} {
    oo::class create Made {
        method inProc {} {
            set x 17    ;# BP inproc
        }
    }
}
makeClass

set c [Child new]
$c plain
$c chained
$c callHidden
$c missing
$c destroy
set f [Filtered new]
$f work
$f mixed
[FilterLast new] work
$obj single
$obj script
Later onClass
$obj own
$obj ownScript
[Renamed new] after
[Copy new] copied
[::ns::Inside new] inNs
[Made new] inProc
puts done
