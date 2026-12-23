# Debugger fixture: a package whose procs are defined by a script without a
# file (as a DLL's embedded init script does), that raises and catches errors.
package ifneeded evalpkg 1.0 [list apply {{} {
    namespace eval ::evalpkg {}
    eval {
        proc ::evalpkg::find {name} {
            if {[catch {open [file join [pwd] no-such-dir $name]} err]} {
                return "fallback"
            }
            close $err
            return found
        }
        ::evalpkg::find init.cfg
        package provide evalpkg 1.0
    }
}}]
