# Runs wish on a script and waits for it to exit, passing stdio through.
#
#   tclsh wish-launcher.tcl <wish> <script> ?arg ...?
#
# Used on Windows: wish is a GUI program and VS Code never sees it exit when
# it is the task process, so the Run command would never finish. tclsh is a
# console program: it waits for wish and returns wish's exit code.
set wish [lindex $argv 0]
set rest [lrange $argv 1 end]
if {[catch {exec -- $wish {*}$rest <@stdin >@stdout 2>@stderr} msg opts]} {
    set code [dict get $opts -errorcode]
    if {[lindex $code 0] eq "CHILDSTATUS"} {
        exit [lindex $code 2]
    }
    puts stderr $msg
    exit 1
}
exit 0
