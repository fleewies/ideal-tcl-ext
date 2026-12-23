# Hover documentation (see docs/specs/hover-docs.md).
#
# Sources: the embedded manual database resources/docs/tcl86.json (built-in Tcl/Tk commands, sub-commands, widget
# options), the package signature database (::tcllsp::Packages) and the workspace procs. Nothing here touches the
# network. The database is decoded once, shortly after start-up, so that a hover costs a few milliseconds.

namespace eval ::tcllsp::HoverDocs {
    variable db {}
    variable loaded 0
    # package name -> dict qualified-proc -> comment, read from the package sources on first use
    variable srcDocs
    array set srcDocs {}
    # packages whose documentation is not the Tcl manual: name -> url
    variable pkgLinks {
        sqlite3 https://www.sqlite.org/tclsqlite.html
        tdom https://tdom.org/
        tcllib https://core.tcl-lang.org/tcllib/doc/trunk/embedded/md/toc.md
    }
    variable manPkgs {http msgcat tcltest platform registry dde}
    variable tcllibMods {
        aes asn base32 base64 bibtex blowfish cmdline comm control coroutine counter crc32 csv des dns doctools fileutil
        ftp ftpd gpg grammar_fa grammar_me grammar_peg html htmlparse http::wget inifile irc jpeg json lambda ldap log
        logger map markdown math md4 md5 mime mkzip ncgi nmea nns ntp otp page paths pki pluginmgr png pop3 pt rc4
        report resolv rest ripemd sasl sha1 sha256 smtp snit soundex stooop stringprep struct tar tepam term textutil
        tie tiff time transfer treeql uev uri uuid valtype virtchannel yaml zip
    }
}

proc ::tcllsp::HoverDocs::Load {} {
    variable db
    variable loaded
    if {$loaded} {
        return
    }
    set loaded 1
    set f [file join [file dirname $::tcllsp::dir] resources docs tcl86.json]
    if {[catch {
        set ch [open $f rb]
        fconfigure $ch -encoding utf-8
        set db [json::decode [read $ch]]
        close $ch
    } err]} {
        catch {close $ch}
        set db {}
        catch {::tcllsp::Log "hover docs: $err"}
    }
}

# Decode in the background shortly after start-up (about 80 ms of work); a hover that comes first loads it itself.
after 300 ::tcllsp::HoverDocs::Load

# ------------------------------------------------------------ links and rendering

# Manual URL of a page: kind is tcl or tk. Setting tcl.hover.manualVersion: 8.6 (default) or 9.0.
proc ::tcllsp::HoverDocs::ManualUrl {kind page} {
    set v 8.6
    catch {set v [dict get $::tcllsp::settings hoverManualVersion]}
    set dir [expr {$kind eq "tk" ? "TkCmd" : "TclCmd"}]
    if {[string match 9* $v]} {
        return https://www.tcl-lang.org/man/tcl9.0/$dir/$page.html
    }
    return https://www.tcl-lang.org/man/tcl8.6/$dir/$page.htm
}

# Markdown card: a tcl code block, a text, and a footer line.
proc ::tcllsp::HoverDocs::Card {syntax text footer} {
    set md "```tcl\n[join $syntax \n]\n```"
    if {$text ne ""} {
        append md "\n\n$text"
    }
    if {$footer ne ""} {
        append md "\n\n$footer"
    }
    return $md
}

# A doc comment as Markdown text (comment markers removed, CRLF safe).
proc ::tcllsp::HoverDocs::CleanComment {cmt} {
    set out {}
    foreach l [split [string map [list \r\n \n] $cmt] \n] {
        regsub {^\s*#+ ?} $l {} l
        lappend out [string trimright $l]
    }
    return [string trim [join $out \n]]
}

# ------------------------------------------------------------ built-in commands

proc ::tcllsp::HoverDocs::Entry {name} {
    variable db
    Load
    set n [string trimleft $name :]
    if {[dict exists $db commands $n]} {
        return [dict get $db commands $n]
    }
    return {}
}

proc ::tcllsp::HoverDocs::Builtin {name} {
    set e [Entry $name]
    if {$e eq ""} {
        return ""
    }
    set text [dict get $e summary]
    set d [dict get $e description]
    if {$d ne "" && ![string equal -nocase $d $text]} {
        set text "$text.\n\n$d"
    }
    set label [dict get {tcl Tcl tk Tk} [dict get $e kind]]
    set url [ManualUrl [dict get $e kind] [dict get $e page]]
    return [Card [dict get $e syntax] $text "$label manual: \[[string trimleft $name :]\]($url)"]
}

proc ::tcllsp::HoverDocs::BuiltinSub {name sub} {
    set e [Entry $name]
    if {$e eq "" || ![dict exists $e subcommands $sub]} {
        return ""
    }
    set s [dict get $e subcommands $sub]
    set url [ManualUrl [dict get $e kind] [dict get $e page]]
    return [Card [dict get $s syntax] [dict get $s summary] \
                "[dict get {tcl Tcl tk Tk} [dict get $e kind]] manual: \[[string trimleft $name :]\]($url)"]
}

# ------------------------------------------------------------ Tk widgets and options

# The widget class of a command name or of a literal widget path created in the text; "" if unknown.
proc ::tcllsp::HoverDocs::WidgetClass {cmd text} {
    variable db
    Load
    if {[dict exists $db widgets $cmd]} {
        return $cmd
    }
    if {[string index $cmd 0] ne "."} {
        return ""
    }
    set pat {(?:^|[\s\x7b\x5b;])((?:ttk::)?[a-z]+)\s+}
    append pat [regsub -all {\W} $cmd {\\&}] {\M}
    if {[regexp -- $pat $text -> cls] && [dict exists $db widgets $cls]} {
        return $cls
    }
    return ""
}

proc ::tcllsp::HoverDocs::Option {opt cmd text} {
    variable db
    Load
    set cls [WidgetClass $cmd $text]
    set where ""
    set desc ""
    set page ""
    if {$cls ne ""} {
        set w [dict get $db widgets $cls]
        set page [dict get $w page]
        if {[dict exists $w options $opt]} {
            set desc [dict get $w options $opt]
            set where "option of `$cls`"
        } elseif {[dict exists $db widgets ttk::widget options $opt] && [string match ttk::* $cls]} {
            set desc [dict get $db widgets ttk::widget options $opt]
            set where "option of `$cls`"
        } elseif {[dict exists $db options $opt]} {
            set desc [dict get $db options $opt]
            set where "standard option of `$cls`"
        }
    }
    if {$desc eq "" && [dict exists $db options $opt]} {
        set desc [dict get $db options $opt]
        set where "standard Tk option"
        set page options
    }
    if {$desc eq "" && $cls eq ""} {
        # Unknown widget class: the first widget (alphabetical) that has the option.
        foreach cl [lsort [dict keys [dict get $db widgets]]] {
            set w [dict get $db widgets $cl]
            if {[dict exists $w options $opt]} {
                set desc [dict get $w options $opt]
                set where "option of `$cl` widgets"
                set page [dict get $w page]
                break
            }
        }
    }
    if {$desc eq ""} {
        return ""
    }
    return [Card $opt $desc "$where \u00b7 Tk manual: \[$page\]([ManualUrl tk $page])"]
}

# Widget command methods: ".w configure", ".w cget"... (class inferred from the text when possible).
proc ::tcllsp::HoverDocs::WidgetMethod {cmd method text} {
    variable db
    Load
    set cls [WidgetClass $cmd $text]
    if {$cls eq ""} {
        set cls button
        set generic 1
    } else {
        set generic 0
    }
    if {![dict exists $db widgets $cls methods $method]} {
        if {$method ni {configure cget}} {
            return ""
        }
        set cls button
    }
    set m [dict get $db widgets $cls methods $method]
    set page [dict get $db widgets $cls page]
    set foot "Tk widget command"
    if {$generic} {
        append foot " (as for `$cls`)"
    }
    return [Card [dict get $m syntax] [dict get $m summary] "$foot \u00b7 Tk manual: \[$page\]([ManualUrl tk $page])"]
}

# ------------------------------------------------------------ packages

proc ::tcllsp::HoverDocs::PackageUrl {pkg} {
    variable pkgLinks
    variable manPkgs
    variable tcllibMods
    if {[dict exists $pkgLinks $pkg]} {
        return [dict get $pkgLinks $pkg]
    }
    if {$pkg in $manPkgs} {
        return [ManualUrl tcl $pkg]
    }
    set top [lindex [split $pkg :] 0]
    if {$pkg in $tcllibMods || $top in $tcllibMods} {
        return [dict get $pkgLinks tcllib]
    }
    return ""
}

proc ::tcllsp::HoverDocs::ArgText {args} {
    set out {}
    foreach a $args {
        if {[dict exists $a default]} {
            lappend out [list [dict get $a name] [dict get $a default]]
        } else {
            lappend out [dict get $a name]
        }
    }
    return $out
}

# One usage line: "cmd sub arg ?arg?".
proc ::tcllsp::HoverDocs::Usage {prefix args} {
    set parts {}
    set n [llength $args]
    set i 0
    foreach a $args {
        incr i
        set nm [dict get $a name]
        if {[dict exists $a default]} {
            lappend parts "?$nm?"
        } else {
            lappend parts $nm
        }
    }
    return [string trim "$prefix [join $parts { }]"]
}

proc ::tcllsp::HoverDocs::PackageSyntax {c} {
    set name [dict get $c name]
    set kind [dict get $c kind]
    set lines {}
    switch -- $kind {
        proc {
            lappend lines "proc $name {[ArgText {*}[dict get $c args]]}"
        }
        ensemble {
            lappend lines "$name subcommand ?arg ...?"
        }
        oo-class - itcl-class {
            lappend lines "class $name"
            if {[dict exists $c superclasses] && [dict get $c superclasses] ne ""} {
                lappend lines "  superclass [join [dict get $c superclasses] { }]"
            }
            lappend lines [Usage "$name new" {*}[dict get $c constructor]]
        }
        widget {
            lappend lines "$name pathName ?options?"
        }
        default {
            lappend lines $name
        }
    }
    return $lines
}

# Sub-commands, methods and options of a package command, as a short bullet list.
proc ::tcllsp::HoverDocs::PackageMembers {c} {
    set name [dict get $c name]
    set out {}
    set max 14
    set subs [dict get $c subcommands]
    if {[llength $subs]} {
        lappend out "**Sub-commands**"
        set i 0
        foreach s $subs {
            if {[incr i] > $max} {
                lappend out "- \u2026 [expr {[llength $subs] - $max}] more"
                break
            }
            lappend out "- `[Usage "$name [dict get $s name]" {*}[dict get $s args]]`"
        }
    }
    if {[dict exists $c methods] && [llength [dict get $c methods]]} {
        set ms [dict get $c methods]
        lappend out "**Methods**"
        set i 0
        foreach s $ms {
            if {[incr i] > $max} {
                lappend out "- \u2026 [expr {[llength $ms] - $max}] more"
                break
            }
            lappend out "- `[Usage [dict get $s name] {*}[dict get $s args]]`"
        }
    }
    set opts [dict get $c options]
    if {[llength $opts]} {
        lappend out "**Options** `[join [lrange $opts 0 29] { }]`[expr {[llength $opts] > 30 ? { \u2026} : {}}]"
    }
    return [join $out \n]
}

# Comments before the procs of a package, from its sources: dict qualified-name -> comment.
proc ::tcllsp::HoverDocs::SourceDocs {pkg ver} {
    variable srcDocs
    if {[info exists srcDocs($pkg)]} {
        return $srcDocs($pkg)
    }
    set docs {}
    set e [::tcllsp::Packages::Resolve $pkg $ver 1]
    if {![llength $e]} {
        set e [::tcllsp::Packages::Resolve $pkg {} 0]
    }
    if {[llength $e]} {
        foreach f [lindex $e 2] {
            if {![file isfile $f] || [file size $f] > 600000 || [catch {::tcllsp::ReadFile $f} text]} {
                continue
            }
            if {[catch {::tcllsp::Analyze $text} a]} {
                continue
            }
            foreach p [dict get $a procs] {
                if {[dict get $p cmt] ne ""} {
                    dict set docs [string trimleft [dict get $p qname] :] [CleanComment [dict get $p cmt]]
                }
            }
        }
    }
    set srcDocs($pkg) $docs
    return $docs
}

proc ::tcllsp::HoverDocs::PackageFooter {pkg ver source} {
    set foot "Package `$pkg` $ver"
    set url [PackageUrl $pkg]
    if {$url ne ""} {
        append foot " \u00b7 \[documentation\]($url)"
    }
    if {$source eq "static"} {
        append foot " \u00b7 _read from the sources_"
    }
    return $foot
}

# Hover for a command (sub eq "") or one of its sub-commands provided by an analyzed package; "" if unknown.
proc ::tcllsp::HoverDocs::PackageCommand {name sub} {
    set r [::tcllsp::Packages::lookup $name]
    if {$r eq ""} {
        return ""
    }
    set pkg [dict get $r package]
    set c [dict get $r command]
    set st [::tcllsp::Packages::status]
    set ver ""
    set source ""
    if {[dict exists $st $pkg]} {
        lassign [dict get $st $pkg] - ver source
    }
    set foot [PackageFooter $pkg $ver $source]
    if {$sub ne ""} {
        foreach s [dict get $c subcommands] {
            if {[dict get $s name] eq $sub} {
                set text ""
                set o [dict get $s options]
                if {[llength $o]} {
                    set text "Options: `[join $o { }]`"
                }
                return [Card [list [Usage "[dict get $c name] $sub" {*}[dict get $s args]]] $text $foot]
            }
        }
        foreach s [expr {[dict exists $c methods] ? [dict get $c methods] : {}}] {
            if {[dict get $s name] eq $sub} {
                return [Card [list [Usage "[dict get $c name] $sub" {*}[dict get $s args]]] "" $foot]
            }
        }
        return ""
    }
    set text [PackageMembers $c]
    if {[dict get $c kind] eq "proc"} {
        set docs [SourceDocs $pkg $ver]
        if {[dict exists $docs [dict get $c name]]} {
            set text "[dict get $docs [dict get $c name]]\n\n$text"
        }
    }
    return [Card [PackageSyntax $c] [string trim $text] $foot]
}

# ------------------------------------------------------------ position -> words

# The command around an offset: {words index} where words is the list of parser words of the innermost command whose
# range holds the offset, and index the word under it; {} if none.
proc ::tcllsp::HoverDocs::Locate {a text offset} {
    set starts {}
    foreach c [dict get $a calls] {
        set s [lindex $c 2]
        if {$s <= $offset} {
            lappend starts $s
        }
    }
    set n 0
    set len [string length $text]
    foreach s [lsort -integer -decreasing -unique $starts] {
        if {[incr n] > 400} {
            break
        }
        set pre [string range $text [expr {max(0, $s - 40)}] [expr {$s - 1}]]
        set nested [regexp {\[\s*$} $pre]
        set i $s
        if {[catch {::tclparse::Command $text i $len $nested} cmd]} {
            continue
        }
        if {[dict get $cmd end] < $offset} {
            continue
        }
        set idx 0
        foreach w [dict get $cmd words] {
            if {[dict get $w start] <= $offset && $offset <= [dict get $w end]} {
                return [list [dict get $cmd words] $idx]
            }
            incr idx
        }
        return {}
    }
    return {}
}

# ------------------------------------------------------------ entry point

# Hover of the word at offset when it is a sub-command, an option, a package command or a documented built-in.
# r is the result of CommandAt (or ""). Returns {markdown start end} or "" (the caller then uses its own text).
proc ::tcllsp::HoverDocs::At {a text offset r} {
    set loc [Locate $a $text $offset]
    if {$loc eq ""} {
        return ""
    }
    lassign $loc words idx
    set w [lindex $words $idx]
    if {![dict get $w literal] || [dict get $w type] eq "brace" && [regexp {\s} [dict get $w value]]} {
        return ""
    }
    set val [dict get $w value]
    set s [dict get $w start]
    set e [dict get $w end]
    if {[dict get $w type] ne "bare"} {
        set s [dict get $w cs]
        set e [dict get $w ce]
    }
    set w0 [lindex $words 0]
    set cmd [expr {[dict get $w0 literal] ? [dict get $w0 value] : ""}]
    set kind [expr {$r eq "" ? "" : [lindex $r 1]}]

    if {$idx == 0} {
        if {$kind eq "builtin" || $kind eq ""} {
            set md [Builtin $val]
            if {$md eq ""} {
                set md [PackageCommand $val ""]
            }
            if {$md ne ""} {
                return [list $md $s $e]
            }
        }
        return ""
    }
    set md ""
    if {[string index $val 0] eq "-" && [string length $val] > 1} {
        if {$cmd ne ""} {
            set md [Option $val $cmd $text]
        } else {
            set md [Option $val "" $text]
        }
        if {$md eq "" && $cmd ne ""} {
            # Option of a package command.
            set pr [::tcllsp::Packages::lookup $cmd]
            if {$pr ne "" && $val in [dict get $pr command options]} {
                set md [Card $val "Option of `[string trimleft $cmd :]`" \
                            [PackageFooter [dict get $pr package] "" ""]]
            }
        }
    } elseif {$idx == 1 && $cmd ne ""} {
        if {[string index $cmd 0] eq "."} {
            set md [WidgetMethod $cmd $val $text]
        } else {
            set md [BuiltinSub $cmd $val]
            if {$md eq ""} {
                set md [PackageCommand $cmd $val]
            }
        }
    } elseif {$idx == 1 && [string index $text [dict get $w0 start]] eq "$"} {
        set md [WidgetMethod {} $val $text]
    }
    if {$md eq ""} {
        return ""
    }
    return [list $md $s $e]
}
