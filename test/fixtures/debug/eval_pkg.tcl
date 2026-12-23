# Debugger fixture: line numbers are used by the tests, keep them stable.
lappend auto_path [file join [file dirname [file dirname [file normalize [info script]]]] lib-outside]
set a 1
package require evalpkg
puts "find=[::evalpkg::find x]"
