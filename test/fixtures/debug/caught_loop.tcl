# Debugger fixture: line numbers are used by the tests, keep them stable.
proc get {d k} {
    if {[catch {dict get $d $k} v]} {
        return {}
    }
    return $v
}
set d [dict create a 1]
set t0 [clock milliseconds]
for {set i 0} {$i < 2000} {incr i} { get $d missing }
puts "ms=[expr {[clock milliseconds] - $t0}]"
