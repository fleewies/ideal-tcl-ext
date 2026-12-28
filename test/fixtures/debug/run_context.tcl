# The folder the script runs in, and the length of one accented letter.
set text "[file tail [pwd]] [string length é]"
puts "é $text"
if {$argc} {
    set f [open [lindex $argv 0] w]
    puts $f $text
    close $f
}
