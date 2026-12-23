# Debugger fixture: line numbers are used by the tests, keep them stable.
lappend auto_path [file join [file dirname [file normalize [info script]]] pkgs]
set a 1
package require skipdemo
puts "v=[skipdemo::value] top=$::skipdemo::top"
set b 2
