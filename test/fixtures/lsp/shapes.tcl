# TclOO and namespace outline fixture (language server).

namespace eval ::draw {
    variable count 0 pen black
    proc reset {} {
        variable count
        set count 0
    }
}

oo::class create ::draw::Canvas {
    variable items
    constructor {} {
        set items {}
    }
    method add {item} {
        lappend items $item
    }
    forward say puts
    self method create_default {} {
        return [my new]
    }
}

oo::define ::draw::Canvas method clear {} {
    set items {}
}

oo::objdefine ::draw::Canvas {
    method instances {} {
        return [info class instances [self]]
    }
}
