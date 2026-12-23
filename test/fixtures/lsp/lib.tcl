# Library used by main.tcl (language server fixture).

namespace eval ::geo {
    namespace export area
    variable unit cm

    # Area of a rectangle.
    # Returns width * height.
    proc area {width {height 1}} {
        variable unit
        return [expr {$width * $height}]
    }

    proc perimeter {width height} {
        return [expr {2 * ($width + $height)}]
    }
}

oo::class create Shape {
    variable name
    constructor {n} {
        set name $n
    }
    method describe {} {
        return "[my label]: $name"
    }
    method label {} {
        return shape
    }
}

proc log {args} {
    puts stderr [join $args]
}
