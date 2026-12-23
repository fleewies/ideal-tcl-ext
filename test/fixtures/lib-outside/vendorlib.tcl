# Debugger fixture: a package outside the program's folder (library code).
namespace eval ::vendorlib {}
proc ::vendorlib::checksum {s} {
    set c 0
    foreach ch [split $s ""] {
        if {[catch {expr {int($ch)}} v]} {
            set v [scan $ch %c]
        }
        set c [expr {($c * 31 + $v) & 0xffffff}]
    }
    return $c
}
proc ::vendorlib::fail {msg} {
    error "vendor: $msg"
}
package provide vendorlib 1.0
