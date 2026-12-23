# Used by the integration tests (Run File with wish): writes the Tk version
# to the file given as first argument, then exits.
package require Tk 8.6
wm withdraw .
set f [open [lindex $argv 0] w]
puts $f [package present Tk]
close $f
puts "tk_run: puts reaches stdout"
flush stdout
exit 0
