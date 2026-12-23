# Methods added to a class created in shapes.tcl (language server fixture).

oo::define ::draw::Canvas method count {} {
    return [llength $items]
}
