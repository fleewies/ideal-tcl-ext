# Debugger fixture: line numbers are used by the tests, keep them stable.
lappend auto_path [file join [file dirname [file dirname [file normalize [info script]]]] lib-outside]
package require vendorlib
proc run {} {
    set r [::vendorlib::fail oops]
    return $r
}
run
