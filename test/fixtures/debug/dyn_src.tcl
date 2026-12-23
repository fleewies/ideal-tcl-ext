# Dynamic breakpoint fixture: loop in a sourced file. Keep line numbers stable.
source [file join [file dirname [info script]] dyn_src_lib.tcl]
runLoop
