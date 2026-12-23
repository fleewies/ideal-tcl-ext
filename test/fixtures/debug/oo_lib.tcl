# Debugger fixture: line numbers are used by the tests, keep them stable.
lappend auto_path [file join [file dirname [file dirname [file normalize [info script]]]] lib-outside]
package require vendorlib
oo::class create ::Application {
    variable n
    constructor {} { set n 0 }
    method work {i} {
        incr n [::vendorlib::checksum "item $i"]
        return $n
    }
    method report {} {
        set r "n=$n"
        return $r
    }
}
set app [::Application new]
set t0 [clock milliseconds]
for {set i 0} {$i < 2000} {incr i} {
    $app work $i
}
set ms [expr {[clock milliseconds] - $t0}]
set big [string repeat abcdefghij 5000]
set c [::vendorlib::checksum $big]
set small [::vendorlib::checksum ab]
puts "[$app report] ms=$ms c=$c small=$small"
