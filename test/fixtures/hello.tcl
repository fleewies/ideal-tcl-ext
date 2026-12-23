# Used by the integration tests: writes the Tcl version to the file given
# as first argument.
set out [lindex $argv 0]
set f [open $out w]
puts $f [info patchlevel]
close $f
