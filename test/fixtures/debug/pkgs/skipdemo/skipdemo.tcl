# Debugger fixture: line numbers are used by the tests, keep them stable.
namespace eval ::skipdemo {
    variable loaded 1
}
proc ::skipdemo::value {} {
    return 42
}
set ::skipdemo::top done
package provide skipdemo 1.0
