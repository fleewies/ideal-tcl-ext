# Debugger fixture: line numbers are used by the tests, keep them stable.
::tcl::tm::path add [file join [file dirname [file normalize [info script]]] mods]
package require heavy
oo::class create Mix {
    method go {} {
        set a [::heavy::crunch 200000]
        set b [::heavy::crunch 200000]
        return [expr {$a + $b}]
    }
}
oo::class create App { method run {} { set r [my go]; set r2 [::heavy::crunch 400000]; return "$r $r2" } }
set app [App new]
oo::objdefine $app mixin Mix
set t0 [clock milliseconds]
puts "[$app run] ms=[expr {[clock milliseconds] - $t0}]"
