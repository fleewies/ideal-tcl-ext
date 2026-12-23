# Debugger fixture: line numbers are used by the tests, keep them stable.
lappend auto_path [file join [file dirname [file dirname [file normalize [info script]]]] lib-outside]
package require vendorlib
oo::class create ::Config::Logger
oo::define ::Config::Logger method log {msg} {
    set c [::vendorlib::checksum [string repeat $msg 5000]]
    set big [string repeat "\x1b\[31mred\x1b\[0m " 5000]
    set n [string length $big]
    return $c
}
oo::class create ::Application {
    method run {} { return [my log abcdef] }
}
set app [::Application new]
oo::objdefine $app mixin ::Config::Logger
puts "done [$app run]"
