# Dynamic breakpoints in a child interpreter (the code runs in the child, the breakpoint is set in the parent's debug session).
set c [interp create]
interp eval $c [list source [file join [file dirname [info script]] dyn2_child_lib.tcl]]
puts "done"
