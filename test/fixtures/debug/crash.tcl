# Debugger fixture: the interpreter is killed (stands for a Tcl panic).
puts "before"
flush stdout
if {$tcl_platform(platform) eq "windows"} {
    exec taskkill /F /PID [pid]
} else {
    exec kill -9 [pid]
}
after 5000
