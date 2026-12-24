# Runs a tcltest file for the Test Explorer: tclsh tcltest-runner.tcl <file> ?tcltest options?
# Forces UTF-8 on stdout / stderr (tclsh uses the system code page on Windows, which garbles test names
# with accents) and reads the test file as UTF-8. The file sees itself as the main script:
# argv0 and [info script] are the file, argv holds the remaining arguments.
fconfigure stdout -encoding utf-8
fconfigure stderr -encoding utf-8
set file [lindex $argv 0]
set argv [lrange $argv 1 end]
set argc [llength $argv]
set argv0 $file
unset file
# (Exit code 70: the file stopped on an error; a file may itself end with `exit 1` when tests failed.)
if {[catch {source -encoding utf-8 $argv0} err opts]} {
    puts stderr [dict get $opts -errorinfo]
    exit 70
}
