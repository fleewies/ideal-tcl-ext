# Package introspection code, evaluated inside a fresh child interpreter by introspect.tcl.
# See docs/specs/package-analysis.md. Everything lives in ::__ix so that it can be
# told apart from the commands of the package.

namespace eval ::__ix {
    variable deadline 0     ;# absolute time (ms) after which nothing is probed
    variable calls 0        ;# probe calls of the current package
    variable truncated 0
    variable probe 1        ;# 0: never call commands with an invalid argument
    variable marker __tclls_probe__
    # Never called, even with an invalid argument: they crash (Itcl 4 builtins and parser commands when
    # used outside a class) or open a native dialog that blocks until the time limit (Tk).
    variable noCall {^::(itcl::(parser|builtin)|tk::fontchooser)::|^::(tk_(getOpenFile|getSaveFile|chooseColor|chooseDirectory|messageBox|dialog|popup)|tk::(dialog|mbox|file|MessageBox)\M)}
    variable noProbe {(?i)exit|quit|kill|shutdown|delete|remove|destroy|^rm$|drop|unlink|write|save}
}

# Every command, wherever it is (names are fully qualified).
proc ::__ix::Snapshot {} {
    set seen {}
    Walk :: seen
    return $seen
}

proc ::__ix::Walk {ns var} {
    upvar 1 $var seen
    foreach c [info commands ${ns}::*] {
        dict set seen [string map {::: ::} $c] 1
    }
    foreach child [namespace children $ns] {
        if {$child ne "::__ix"} {
            Walk $child seen
        }
    }
}

proc ::__ix::Args {cmd} {
    set out {}
    if {[catch {info args $cmd} names]} {
        return {}
    }
    foreach a $names {
        if {[info default $cmd $a d]} {
            lappend out [dict create name $a default $d]
        } else {
            lappend out [dict create name $a]
        }
    }
    return $out
}

# Arguments of a formal argument list (as given to proc or method).
proc ::__ix::ArgSpec {spec} {
    set out {}
    foreach a $spec {
        if {[llength $a] > 1} {
            lappend out [dict create name [lindex $a 0] default [lindex $a 1]]
        } else {
            lappend out [dict create name $a]
        }
    }
    return $out
}

proc ::__ix::Kind {cmd} {
    # First: in Itcl 4 an Itcl class is also a TclOO class
    if {[namespace exists ::itcl] && ![catch {::itcl::is class $cmd} r] && $r} {
        return itcl-class
    }
    if {[info object isa class $cmd]} {
        return oo-class
    }
    if {[namespace ensemble exists $cmd]} {
        return ensemble
    }
    if {[info procs $cmd] ne ""} {
        return proc
    }
    return command
}

# Names found in an error message such as: bad option "x": must be a, b, or c
proc ::__ix::ParseNames {msg} {
    if {![regexp {^(?:bad|unknown|ambiguous)[^"]*"[^"]*"[^:]*: (?:must be one of|should be one of|must be|should be) (.*)$} \
              [lindex [split $msg \n] 0] -> list]} {
        return {}
    }
    set list [string map [list ", or " ", " " or " ", "] $list]
    set names {}
    foreach n [split $list ,] {
        set n [string trim $n]
        # "name ?arg?" or an ellipsis: keep the first word only
        set n [lindex [split $n " "] 0]
        if {$n ne "" && $n ne "..." && ![string match {\?*} $n] && ![string match <* $n]} {
            lappend names $n
        }
    }
    return [lsort -unique $names]
}

# Calls "words __tclls_probe__" and returns the names the error message lists.
proc ::__ix::Probe {words} {
    variable deadline
    variable calls
    variable truncated
    variable marker
    if {$calls >= 400 || [clock milliseconds] > $deadline} {
        set truncated 1
        return {}
    }
    incr calls
    if {![catch {{*}$words $marker} msg]} {
        return {}
    }
    return [ParseNames $msg]
}

# Sub-commands and options of a command by probing, depth levels deep.
proc ::__ix::Sub {words depth} {
    variable noProbe
    variable marker
    set subs {}
    set opts {}
    set names [Probe $words]
    set n 0
    foreach name $names {
        if {[string match -* $name]} {
            lappend opts $name
            continue
        }
        set rec [dict create name $name args {} subcommands {} options {}]
        if {$depth > 1 && $n < 60 && ![regexp $noProbe $name]} {
            incr n
            lassign [Sub [concat $words [list $name]] [expr {$depth - 1}]] s o
            dict set rec subcommands $s
            dict set rec options $o
        }
        lappend subs $rec
    }
    return [list $subs $opts]
}

proc ::__ix::Ensemble {cmd} {
    set ns [namespace ensemble configure $cmd -namespace]
    set map [namespace ensemble configure $cmd -map]
    set subs {}
    if {[dict size $map]} {
        foreach name [lsort [dict keys $map]] {
            set target [lindex [dict get $map $name] 0]
            lappend subs [dict create name $name args [TargetArgs $ns $target] subcommands {} options {}]
        }
        return $subs
    }
    set names [namespace ensemble configure $cmd -subcommands]
    if {![llength $names]} {
        set names [namespace eval $ns {namespace export}]
        set found {}
        foreach pat $names {
            foreach c [info commands ${ns}::$pat] {
                lappend found [namespace tail $c]
            }
        }
        set names $found
    }
    foreach name [lsort -unique $names] {
        lappend subs [dict create name $name args [TargetArgs $ns $name] subcommands {} options {}]
    }
    return $subs
}

proc ::__ix::TargetArgs {ns target} {
    foreach c [list $target ${ns}::$target] {
        if {[info procs $c] ne ""} {
            return [Args $c]
        }
    }
    return {}
}

proc ::__ix::OOClass {cmd} {
    set methods {}
    foreach m [lsort [info class methods $cmd]] {
        set args {}
        catch {set args [ArgSpec [lindex [info class definition $cmd $m] 0]]}
        lappend methods [dict create name $m args $args]
    }
    set ctor {}
    catch {set ctor [ArgSpec [lindex [info class constructor $cmd] 0]]}
    return [dict create methods $methods constructor $ctor superclasses [info class superclasses $cmd]]
}

# Arguments of an Itcl function in the form of procs (name, default). Itcl 4 gives them with -params;
# -args gives the usage form of Itcl 4 (?name?, ?value -option value...?) which is normalized.
proc ::__ix::ItclArgs {cmd f} {
    set list {}
    foreach flag {-params -args} {
        if {![catch {namespace eval $cmd [list info function $f $flag]} list]} {
            break
        }
        set list {}
    }
    set out {}
    foreach a $list {
        if {[llength $a] > 1} {
            lappend out [dict create name [lindex $a 0] default [lindex $a 1]]
        } elseif {[regexp {^\?([A-Za-z_][A-Za-z0-9_]*)\?$} $a -> n]} {
            # -args only says "optional": the default comes from info default
            set d ""
            catch {
                namespace eval [namespace qualifiers $f] [list info default [namespace tail $f] $n ::__ix::itclDefault]
                set d $::__ix::itclDefault
            }
            lappend out [dict create name $n default $d]
        } elseif {[regexp {^[A-Za-z_][A-Za-z0-9_]*$} $a]} {
            lappend out [dict create name $a]
        } else {
            # ?arg arg ...?, ?-option? ?value -option value...?: any number of arguments
            lappend out [dict create name args]
            break
        }
    }
    return $out
}

proc ::__ix::ItclClass {cmd} {
    set methods {}
    set seen {}
    set ctor {}
    set ctorSeen 0
    set supers {}
    catch {
        foreach f [namespace eval $cmd {info function}] {
            set short [namespace tail $f]
            set args {}
            catch {set args [ItclArgs $cmd $f]}
            if {$short eq "constructor"} {
                # The first one listed is the class's own: the parent's must not replace it
                if {!$ctorSeen} {
                    set ctor $args
                    set ctorSeen 1
                }
                continue
            }
            if {$short eq "destructor" || [dict exists $seen $short]} {
                continue
            }
            dict set seen $short 1
            lappend methods [dict create name $short args $args]
        }
    }
    catch {set supers [namespace eval $cmd {info inherit}]}
    return [dict create methods [lsort -index 1 $methods] constructor $ctor superclasses $supers]
}

# A command that creates a window: describe its options with a temporary widget.
proc ::__ix::Widget {cmd} {
    variable marker
    set path .__ix_probe
    if {[info commands ::winfo] eq "" || [catch {$cmd $path} ]} {
        return {}
    }
    set opts {}
    catch {
        foreach o [$path configure] {
            lappend opts [lindex $o 0]
        }
    }
    lassign [Sub [list $path] 1] subs _
    catch {destroy $path}
    return [list [lsort -unique $opts] $subs]
}

proc ::__ix::Describe {cmd} {
    variable probe
    variable noCall
    variable noProbe
    variable marker
    set name [regsub {^::} $cmd {}]
    set kind [Kind $cmd]
    set rec [dict create name $name kind $kind args {} subcommands {} options {}]
    switch -- $kind {
        proc {
            dict set rec args [Args $cmd]
        }
        ensemble {
            dict set rec subcommands [Ensemble $cmd]
        }
        oo-class {
            set rec [dict merge $rec [OOClass $cmd]]
        }
        itcl-class {
            set rec [dict merge $rec [ItclClass $cmd]]
        }
        command {
            if {!$probe || [regexp $noProbe [namespace tail $cmd]] || [regexp $noCall $cmd]} {
                return $rec
            }
            # A widget command fails on a bad window path name, not on a bad option
            if {[info commands ::winfo] eq "" || [catch {$cmd $marker} msg] == 0 || ![regexp {bad window path name} $msg]} {
                lassign [Sub [list $cmd] 2] subs opts
                dict set rec subcommands $subs
                dict set rec options $opts
            } else {
                set w [Widget $cmd]
                if {[llength $w]} {
                    dict set rec kind widget
                    dict set rec options [lindex $w 0]
                    dict set rec subcommands [lindex $w 1]
                }
            }
        }
    }
    return $rec
}

# Loads the package and describes what it created. Returns a dict.
proc ::__ix::Run {name version exact deadlineMs {probeOn 1}} {
    variable probe
    set probe $probeOn
    variable deadline
    variable truncated
    set deadline $deadlineMs
    # The first package lookup loads the package machinery (pkg::create, tclPkgSetup, ...): not the package's
    catch {package require __tclls_unknown_package__}
    set before [Snapshot]
    set req [list $name]
    if {$version ne ""} {
        set req [expr {$exact ? [list -exact $name $version] : [list $name $version]}]
    }
    set loaded [package require {*}$req]
    if {[info commands ::wm] ne ""} {
        catch {wm withdraw .}
    }
    set after [Snapshot]
    set cmds {}
    foreach c [lsort [dict keys $after]] {
        # my, next, ... of the namespace of each TclOO object are not commands of the package
        if {![dict exists $before $c] && ![regexp {^::oo::Obj[0-9]+::} $c]} {
            # Itcl adds built-in commands to the namespace of each class
            if {[namespace exists ::itcl] && ![catch {::itcl::is class [namespace qualifiers $c]} q] && $q} {
                continue
            }
            if {[catch {Describe $c} rec]} {
                set rec [dict create name [regsub {^::} $c {}] kind command args {} subcommands {} options {}]
            }
            lappend cmds $rec
        }
    }
    return [dict create package $name version $loaded truncated $truncated commands $cmds]
}
