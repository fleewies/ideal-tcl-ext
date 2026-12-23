# Debugger fixture: line numbers are used by the tests, keep them stable.
source [file join [file dirname [info script]] helper util.tcl]
set x [util 2]
puts "x=$x"
