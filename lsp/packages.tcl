# Analysis of the packages required by the workspace (see docs/specs/package-analysis.md).
#
# Detects `package require` commands, learns what each package provides (commands, sub-commands,
# options) by loading it in a child process (resources/introspect.tcl), falls back to a static reading
# of its sources, and keeps the result in memory and on disk.

namespace eval ::tcllsp::Packages {
    variable Req         ;# document key -> list of {uri name version exact line character}
    array set Req {}
    variable Sig         ;# package name -> dict {json version source error key}
    array set Sig {}
    variable Fail        ;# package name -> error text
    array set Fail {}
    variable Done        ;# package name -> "version/exact" requested when it was analyzed
    array set Done {}
    variable Dec         ;# package name -> decoded signature (for lookup)
    array set Dec {}
    variable Queue {}
    variable Enabled 0
    variable Kick {}
    variable Index {}    ;# dict name -> list of {version dir files binary}; empty = not built
    variable IndexBuilt 0
    variable Cur {}      ;# the running job: dict
    variable Seq 0
    variable Limit 10000 ;# ms per package
}

proc ::tcllsp::Packages::Setting {key default} {
    variable ::tcllsp::settings
    if {[dict exists $::tcllsp::settings $key]} {
        return [dict get $::tcllsp::settings $key]
    }
    return $default
}

# ------------------------------------------------------------ detection

# The `package require` commands of a text: list of dicts {name version exact line character}.
proc ::tcllsp::Packages::Scan {text} {
    set out {}
    set re {\mpackage[ \t]+require[ \t]+(-exact[ \t]+)?([^\s\]\};]+)(?:[ \t]+([0-9][^\s\]\};]*))?}
    set ln 0
    foreach line [split $text \n] {
        incr ln
        if {[string first package $line] < 0 || [string match #* [string trimleft $line]]} {
            continue
        }
        set start 0
        while {[regexp -indices -start $start $re $line all ex nm ver]} {
            set start [expr {[lindex $all 1] + 1}]
            set name [string range $line {*}$nm]
            set col [lindex $nm 0]
            if {$name eq "Tcl" || ![regexp {^[A-Za-z0-9_][A-Za-z0-9_:.+-]*$} $name]} {
                continue
            }
            # (not expr: it would turn 1.10 into 1.1)
            set v ""
            if {[lindex $ver 0] >= 0} {
                set v [string range $line {*}$ver]
            }
            lappend out [dict create name $name version $v exact [expr {[lindex $ex 0] >= 0}] \
                             line [expr {$ln - 1}] character $col]
        }
    }
    return $out
}

# Called by the server each time a document text is set.
proc ::tcllsp::Packages::DocChanged {key uri text} {
    variable Req
    variable Enabled
    set had [info exists Req($key)]
    if {[string first package $text] < 0} {
        if {$had} {
            unset Req($key)
        }
        return
    }
    set list {}
    foreach r [Scan $text] {
        lappend list [dict replace $r uri $uri]
    }
    if {[llength $list]} {
        set Req($key) $list
        if {$Enabled} {
            ScheduleNew
        }
    } elseif {$had} {
        unset Req($key)
    }
}

proc ::tcllsp::Packages::DocRemoved {key} {
    variable Req
    unset -nocomplain Req($key)
}

# One dict per required package: {name version exact locations}; version is the highest requested.
proc ::tcllsp::Packages::Required {} {
    variable Req
    set by {}
    foreach key [lsort [array names Req]] {
        foreach r $Req($key) {
            set n [dict get $r name]
            if {![dict exists $by $n]} {
                dict set by $n [dict create name $n version "" exact 0 locations {}]
            }
            set rec [dict get $by $n]
            set v [dict get $r version]
            if {$v ne "" && ([dict get $rec version] eq "" || ![catch {package vcompare $v [dict get $rec version]} c] && $c > 0)} {
                dict set rec version $v
                dict set rec exact [dict get $r exact]
            }
            dict lappend rec locations [list [dict get $r uri] [dict get $r line] [dict get $r character]]
            dict set by $n $rec
        }
    }
    set out {}
    foreach n [lsort [dict keys $by]] {
        lappend out [dict get $by $n]
    }
    return $out
}

proc ::tcllsp::Packages::RequiredOf {name} {
    foreach r [Required] {
        if {[dict get $r name] eq $name} {
            return $r
        }
    }
    return {}
}

# ------------------------------------------------------------ queue

proc ::tcllsp::Packages::Start {} {
    variable Enabled
    set Enabled 1
    ScheduleNew
}

# Queues the required packages that are not analyzed yet (or whose requirement changed).
proc ::tcllsp::Packages::ScheduleNew {} {
    variable Kick
    after cancel $Kick
    set Kick [after 1000 ::tcllsp::Packages::Enqueue]
}

proc ::tcllsp::Packages::Enqueue {} {
    variable Queue
    variable Done
    variable Cur
    foreach r [Required] {
        set n [dict get $r name]
        set k "[dict get $r version]/[dict get $r exact]"
        if {[info exists Done($n)] && $Done($n) eq $k} {
            continue
        }
        if {[dict exists $Cur name] && [dict get $Cur name] eq $n} {
            continue
        }
        if {$n ni $Queue} {
            lappend Queue $n
        }
    }
    Next
}

proc ::tcllsp::Packages::Busy {} {
    variable Cur
    variable Queue
    return [expr {[dict size $Cur] > 0 || [llength $Queue] > 0}]
}

proc ::tcllsp::Packages::Next {} {
    variable Queue
    variable Cur
    variable Done
    while {![dict size $Cur]} {
        if {![llength $Queue]} {
            ::tcllsp::Notify tcl/packagesIndexed [json::obj count [array size Done]]
            return
        }
        set name [lindex $Queue 0]
        set Queue [lrange $Queue 1 end]
        set r [RequiredOf $name]
        if {![dict size $r]} {
            continue
        }
        set Done($name) "[dict get $r version]/[dict get $r exact]"
        if {[catch {Analyze1 $name [dict get $r version] [dict get $r exact]} err opts]} {
            Failed $name "internal error: $err"
            ::tcllsp::Log "package $name: [dict get $opts -errorinfo]"
        }
    }
}

# Starts the analysis of one package: cache, child process, or static reading.
proc ::tcllsp::Packages::Analyze1 {name req exact} {
    variable Cur
    set entry [Resolve $name $req $exact]
    set ver [expr {[llength $entry] ? [lindex $entry 0] : ""}]
    set mode [Setting packagesIntrospect 1]
    if {$mode eq "installed" && [llength $entry] && [InWorkspace [lindex $entry 1]]} {
        FinishStatic $name $entry "package of the workspace: its code is not run (tcl.packages.introspect)"
        return
    }
    if {$mode eq "installed" || $mode} {
        if {$ver ne "" && [CacheLoad $name $ver]} {
            return
        }
        set Cur [dict create name $name req $req exact $exact entry $entry mode tclsh probe 1 timedOut 0 buf {}]
        Spawn
        return
    }
    FinishStatic $name $entry "introspection disabled"
}

# ------------------------------------------------------------ cache

proc ::tcllsp::Packages::CacheFile {name ver} {
    set dir [Setting packagesCacheDir ""]
    if {$dir eq ""} {
        return ""
    }
    return [file join $dir [regsub -all {[^A-Za-z0-9_.+-]} $name _]@[regsub -all {[^A-Za-z0-9_.+-]} $ver _].json]
}

proc ::tcllsp::Packages::CacheLoad {name ver} {
    variable Sig
    set f [CacheFile $name $ver]
    if {$f eq "" || ![file isfile $f]} {
        return 0
    }
    if {[catch {
        set json [::tcllsp::ReadFile $f]
        set d [json::decode $json]
        if {[dict get $d package] ne $name || [dict get $d version] ne $ver} {
            error "stale"
        }
    }]} {
        return 0
    }
    set Sig($name) [dict create json $json version $ver source cache error "" key ""]
    return 1
}

proc ::tcllsp::Packages::CacheStore {name ver json} {
    set f [CacheFile $name $ver]
    if {$f eq ""} {
        return
    }
    catch {
        file mkdir [file dirname $f]
        set ch [open $f w]
        fconfigure $ch -encoding utf-8
        puts -nonewline $ch $json
        close $ch
    }
}

# ------------------------------------------------------------ child process

# 1 when a package folder is the project's own: in a workspace folder, and
# not in one of tcl.packages.autoPath.
proc ::tcllsp::Packages::InWorkspace {dir} {
    set key [::tcllsp::PathKey $dir]/
    foreach {paths in} [list [ExtraPaths 0] 0 $::tcllsp::folders 1] {
        foreach p $paths {
            set p [string trimright [::tcllsp::PathKey $p] /]/
            if {[string equal -length [string length $p] $p $key]} {
                return $in
            }
        }
    }
    return 0
}

# The folders of tcl.packages.autoPath, then those of the workspace.
proc ::tcllsp::Packages::ExtraPaths {{workspace 1}} {
    set folders $::tcllsp::folders
    set out {}
    foreach p [Setting packagesAutoPath {}] {
        if {[llength $folders]} {
            set p [string map [list \${workspaceFolder} [lindex $folders 0]] $p]
            if {[file pathtype $p] eq "relative"} {
                set p [file join [lindex $folders 0] $p]
            }
        }
        lappend out [file normalize $p]
    }
    if {$workspace} {
        foreach f $folders {
            lappend out $f [file join $f lib]
        }
    }
    set res {}
    foreach p $out {
        if {[file isdirectory $p] && $p ni $res} {
            lappend res $p
        }
    }
    return $res
}

proc ::tcllsp::Packages::TempDir {} {
    set d [Setting packagesCacheDir ""]
    if {$d ne ""} {
        catch {file mkdir $d}
        if {[file isdirectory $d]} {
            return $d
        }
    }
    foreach v {TMPDIR TEMP TMP} {
        if {[info exists ::env($v)] && [file isdirectory $::env($v)]} {
            return $::env($v)
        }
    }
    return /tmp
}

proc ::tcllsp::Packages::Spawn {} {
    variable Cur
    variable Seq
    variable Limit
    set exe [expr {[dict get $Cur mode] eq "wish" ? [Setting wishPath ""] : [Setting tclshPath ""]}]
    if {$exe eq "" && [dict get $Cur mode] eq "tclsh"} {
        set exe [info nameofexecutable]
    }
    if {$exe eq ""} {
        Complete "no wish interpreter configured (tcl.wishPath)"
        return
    }
    set script [file normalize [file join $::tcllsp::dir .. resources introspect.tcl]]
    set out [file join [TempDir] tclls-[pid]-[incr Seq].json]
    file delete $out
    set null [expr {$::tcllsp::windows ? "NUL" : "/dev/null"}]
    set cmd [list $exe $script [dict get $Cur name] [dict get $Cur req] [dict get $Cur exact] \
                 [ExtraPaths [expr {[Setting packagesIntrospect 1] ne "installed"}]] [dict get $Cur probe] $out]
    if {[catch {open [list | {*}$cmd < $null 2>@1] r} ch]} {
        Complete "cannot start $exe: $ch"
        return
    }
    fconfigure $ch -blocking 0 -encoding utf-8 -translation lf
    dict set Cur chan $ch
    dict set Cur out $out
    dict set Cur timer [after $Limit [list ::tcllsp::Packages::Timeout $ch]]
    fileevent $ch readable [list ::tcllsp::Packages::Readable $ch]
}

proc ::tcllsp::Packages::Readable {ch} {
    variable Cur
    if {![dict exists $Cur chan] || [dict get $Cur chan] ne $ch} {
        catch {close $ch}
        return
    }
    set data [read $ch]
    set buf [dict get $Cur buf]
    dict set Cur buf [string range $buf$data end-2000 end]
    if {[eof $ch]} {
        fileevent $ch readable {}
        after cancel [dict get $Cur timer]
        catch {fconfigure $ch -blocking 1; close $ch}
        Exited
    }
}

proc ::tcllsp::Packages::Timeout {ch} {
    variable Cur
    if {![dict exists $Cur chan] || [dict get $Cur chan] ne $ch} {
        return
    }
    dict set Cur timedOut 1
    set pid [pid $ch]
    catch {
        if {$::tcllsp::windows} {
            exec taskkill /F /T /PID $pid
        } else {
            exec kill -9 $pid
        }
    }
}

# The child ended: read its result, retry in another mode, or finish.
proc ::tcllsp::Packages::Exited {} {
    variable Cur
    set name [dict get $Cur name]
    set out [dict get $Cur out]
    set json ""
    if {[file isfile $out]} {
        catch {set json [::tcllsp::ReadFile $out]}
        file delete $out
    }
    set res {}
    if {$json ne ""} {
        catch {set res [json::decode $json]}
    }
    if {[dict size $res] && ![dict exists $res error] && ![llength [dict get $res commands]]} {
        # Loaded but no command seen (binary or lazy package): try the sources
        Complete "the package added no command"
        return
    }
    if {[dict size $res] && ![dict exists $res error]} {
        set ver [dict get $res version]
        CacheStore $name $ver $json
        Succeeded $name $json $ver introspect ""
        return
    }
    if {[dict get $Cur timedOut]} {
        Complete "timeout: no result after [expr {[set ::tcllsp::Packages::Limit] / 1000}] s"
        return
    }
    if {[dict size $res]} {
        set err [dict get $res error]
        if {[dict get $Cur mode] eq "tclsh" && [Setting wishPath ""] ne "" \
                && [regexp -nocase {\mtk\M|display|can't find package Tk} $err]} {
            dict set Cur mode wish
            Spawn
            return
        }
        Complete $err
        return
    }
    # No result at all: the process crashed, probably while probing a command
    if {[dict get $Cur probe]} {
        dict set Cur probe 0
        dict set Cur buf {}
        Spawn
        return
    }
    Complete "the process ended without result: [string trim [dict get $Cur buf]]"
}

# Introspection failed: static analysis, else failure.
proc ::tcllsp::Packages::Complete {err} {
    variable Cur
    set name [dict get $Cur name]
    set entry [dict get $Cur entry]
    set Cur {}
    ::tcllsp::Log "package $name: $err"
    FinishStatic $name $entry $err
}

proc ::tcllsp::Packages::FinishStatic {name entry err} {
    set json ""
    if {[llength $entry]} {
        catch {set json [StaticAnalyze $name $entry]} e
        if {![string match \{* $json]} {
            ::tcllsp::Log "package $name: static analysis failed: $e"
            set json ""
        }
    }
    if {$json ne "" && [llength [dict get [json::decode $json] commands]]} {
        Succeeded $name $json [lindex $entry 0] static $err
    } else {
        Failed $name [expr {[llength $entry] ? $err : "package not found ($err)"}]
    }
}

proc ::tcllsp::Packages::Succeeded {name json ver source err} {
    variable Sig
    variable Dec
    variable Cur
    set Cur {}
    set Sig($name) [dict create json $json version $ver source $source error $err]
    unset -nocomplain Dec($name)
    after idle ::tcllsp::Packages::Next
}

proc ::tcllsp::Packages::Failed {name err} {
    variable Fail
    variable Cur
    set Cur {}
    set Fail($name) $err
    after idle ::tcllsp::Packages::Next
}

# ------------------------------------------------------------ package lookup (pkgIndex.tcl, .tm)

proc ::tcllsp::Packages::SearchDirs {} {
    set dirs {}
    foreach d [concat [ExtraPaths] $::auto_path] {
        if {[file isdirectory $d] && $d ni $dirs} {
            lappend dirs $d
        }
    }
    return $dirs
}

# dict: name -> list of {version dir files binary}
proc ::tcllsp::Packages::BuildIndex {} {
    variable Index
    variable IndexBuilt
    if {$IndexBuilt} {
        return $Index
    }
    set Index {}
    foreach d [SearchDirs] {
        set files [concat [glob -nocomplain -directory $d pkgIndex.tcl] \
                       [glob -nocomplain -directory $d */pkgIndex.tcl] \
                       [glob -nocomplain -directory $d */*/pkgIndex.tcl]]
        foreach f $files {
            if {[catch {::tcllsp::ReadFile $f} text]} {
                continue
            }
            set dir [file dirname $f]
            foreach {all n v rest} [regexp -all -inline -line {package\s+ifneeded\s+("[^"]+"|\{[^\}]*\}|\S+)\s+(\S+)(.*)$} $text] {
                set n [string trim $n "\"\{\}"]
                set src {}
                foreach {a parts} [regexp -all -inline {\[file join \$dir ([^\]]+)\]} $rest] {
                    set p [file join $dir {*}[lmap x $parts {string trim $x "\"\{\}"}]]
                    lappend src $p
                }
                foreach {a part} [regexp -all -inline {source\s+(?:-encoding\s+\S+\s+)?\$dir/([^\s\]\}"]+)} $rest] {
                    lappend src [file join $dir $part]
                }
                dict lappend Index $n [list $v $dir $src [regexp {\mload\M} $rest]]
            }
        }
    }
    # Tcl modules
    set tm [concat [::tcl::tm::path list] [ExtraPaths]]
    foreach d $tm {
        foreach f [glob -nocomplain -directory $d *.tm */*.tm */*/*.tm] {
            if {[regexp {^(.*)-([0-9][0-9a-z.]*)\.tm$} [file tail $f] -> n v]} {
                set rel [string range [file dirname $f] [expr {[string length $d] + 1}] end]
                set qn [join [concat [split $rel /] [list $n]] ::]
                set qn [string trimleft $qn :]
                dict lappend Index $qn [list $v [file dirname $f] [list $f] 0]
            }
        }
    }
    set IndexBuilt 1
    return $Index
}

# Best {version dir files binary} for a requirement, or {}.
proc ::tcllsp::Packages::Resolve {name req exact} {
    set best {}
    set idx [BuildIndex]
    if {![dict exists $idx $name]} {
        return {}
    }
    foreach e [dict get $idx $name] {
        set v [lindex $e 0]
        if {$req ne ""} {
            if {$exact ? $v ne $req : [catch {package vsatisfies $v $req} ok] || !$ok} {
                continue
            }
        }
        if {![llength $best] || (![catch {package vcompare $v [lindex $best 0]} c] && $c > 0)} {
            set best $e
        }
    }
    return $best
}

# ------------------------------------------------------------ static analysis

proc ::tcllsp::Packages::ArgsOf {spec} {
    set out {}
    foreach a $spec {
        if {[llength $a] > 1} {
            lappend out [json::obj name [json::str [lindex $a 0]] default [json::str [lindex $a 1]]]
        } else {
            lappend out [json::obj name [json::str $a]]
        }
    }
    return [json::arr $out]
}

proc ::tcllsp::Packages::Sub {name argsJson} {
    return [json::obj name [json::str $name] args $argsJson subcommands {[]} options {[]}]
}

proc ::tcllsp::Packages::StaticAnalyze {name entry} {
    lassign $entry ver dir files binary
    set cmds {}    ;# command name -> JSON
    set procs {}   ;# qualified name -> argspec (top-level procs)
    foreach f $files {
        if {![file isfile $f] || [catch {::tcllsp::ReadFile $f} text]} {
            continue
        }
        set a [::tcllsp::Analyze $text]
        set classes {}
        set methods {}
        array unset range
        foreach p [dict get $a procs] {
            set q [dict get $p qname]
            switch -- [dict get $p kind] {
                proc {
                    if {[dict get $p class] eq ""} {
                        dict set procs $q [dict get $p args]
                    } else {
                        dict lappend methods [dict get $p class] [json::obj name [json::str [dict get $p name]] args [ArgsOf [dict get $p args]]]
                    }
                }
                method {
                    dict lappend methods [dict get $p class] [json::obj name [json::str [dict get $p name]] args [ArgsOf [dict get $p args]]]
                }
                class {
                    lappend classes $q
                    set range($q) [list [dict get $p start] [dict get $p end]]
                }
            }
        }
        foreach c $classes {
            set kind [expr {[regexp "itcl::(?:class|widget)\\s+[string trimleft $c :]\\M" $text] ? "itcl-class" : "oo-class"}]
            set ms [expr {[dict exists $methods $c] ? [dict get $methods $c] : {}}]
            set ctor {[]}
            if {[regexp -- {\mconstructor\s+(\{(?:[^{}]|\{[^{}]*\})*\}|\S+)\s*\{} [string range $text {*}$range($c)] -> cargs]} {
                set ctor [ArgsOf [lindex $cargs 0]]
            }
            dict set cmds [string trimleft $c :] [json::obj name [json::str [string trimleft $c :]] kind [json::str $kind] \
                args {[]} subcommands {[]} options {[]} methods [json::arr $ms] constructor $ctor superclasses {[]}]
        }
        # namespace ensemble create: sub-commands are the -map keys, -subcommands, or the exported procs
        set exports {}
        foreach {m g} [regexp -all -inline {namespace\s+export\s+([^\n;\}]+)} $text] {
            lappend exports {*}$g
        }
        set evals [regexp -all -inline -indices {namespace\s+eval\s+(\S+)\s*\{} $text]
        foreach {pos} [regexp -all -inline -indices {namespace\s+ensemble\s+create[^\n]*} $text] {
            set at [lindex $pos 0]
            set ens ""
            foreach {all g} $evals {
                if {[lindex $all 0] < $at} {
                    set ens [string trimleft [string range $text {*}$g] :]
                }
            }
            if {$ens eq ""} {
                continue
            }
            set line [string range $text {*}$pos]
            set names {}
            if {[regexp -- {-map\s*\{([^\}]*)\}} $line -> map]} {
                foreach {k v} $map {
                    lappend names $k
                }
            } elseif {[regexp -- {-subcommands\s*\{([^\}]*)\}} $line -> sl]} {
                set names $sl
            } else {
                dict for {q spec} $procs {
                    if {[string trimleft [::tcllsp::NsOf $q] :] eq $ens} {
                        set t [namespace tail $q]
                        if {![llength $exports] || [lsearch -glob -inline -all $exports $t] ne ""} {
                            lappend names $t
                        }
                    }
                }
            }
            set subs {}
            foreach n [lsort -unique $names] {
                set spec {}
                if {[dict exists $procs ::${ens}::$n]} {
                    set spec [dict get $procs ::${ens}::$n]
                }
                lappend subs [Sub $n [ArgsOf $spec]]
            }
            dict set cmds $ens [json::obj name [json::str $ens] kind [json::str ensemble] args {[]} \
                                    subcommands [json::arr $subs] options {[]}]
        }
    }
    dict for {q spec} $procs {
        set n [string trimleft $q :]
        if {![dict exists $cmds $n]} {
            dict set cmds $n [json::obj name [json::str $n] kind [json::str proc] args [ArgsOf $spec] \
                                  subcommands {[]} options {[]}]
        }
    }
    set list {}
    foreach n [lsort [dict keys $cmds]] {
        lappend list [dict get $cmds $n]
    }
    return [json::obj package [json::str $name] version [json::str $ver] truncated false commands [json::arr $list]]
}

# ------------------------------------------------------------ API

proc ::tcllsp::Packages::Info {r} {
    variable Sig
    variable Fail
    set n [dict get $r name]
    set locs {}
    foreach l [dict get $r locations] {
        lassign $l uri line ch
        lappend locs [json::obj uri [json::str $uri] line $line character $ch]
    }
    set status pending
    set source ""
    set err ""
    set sig null
    if {[info exists Sig($n)]} {
        set status ok
        set source [dict get $Sig($n) source]
        set err [dict get $Sig($n) error]
        set sig [dict get $Sig($n) json]
    } elseif {[info exists Fail($n)]} {
        set status failed
        set err $Fail($n)
    }
    return [json::obj name [json::str $n] requested [json::str [dict get $r version]] status [json::str $status] \
                source [json::str $source] error [json::str $err] locations [json::arr $locs] signature $sig]
}

# The whole database as JSON text: {"scanning": bool, "packages": [...]}.
proc ::tcllsp::Packages::signatures {} {
    set list {}
    foreach r [Required] {
        lappend list [Info $r]
    }
    return [json::obj scanning [json::bool [Busy]] packages [json::arr $list]]
}

# The decoded signature of a package. Tcl does not report the arguments of a constructor with an empty body
# (`info class constructor`), so those are read from the sources.
proc ::tcllsp::Packages::Decode {n} {
    variable Sig
    set d [json::decode [dict get $Sig($n) json]]
    if {[dict get $Sig($n) source] eq "static"} {
        return $d
    }
    set need 0
    foreach c [dict get $d commands] {
        if {[string match *class [dict get $c kind]] && ![llength [dict get $c constructor]]} {
            set need 1
        }
    }
    if {!$need} {
        return $d
    }
    set entry [Resolve $n [dict get $Sig($n) version] 1]
    if {![llength $entry]} {
        set entry [Resolve $n {} 0]
    }
    if {![llength $entry] || [catch {json::decode [StaticAnalyze $n $entry]} st]} {
        return $d
    }
    set ctors {}
    foreach c [dict get $st commands] {
        if {[dict exists $c constructor] && [llength [dict get $c constructor]]} {
            dict set ctors [dict get $c name] [dict get $c constructor]
        }
    }
    set cmds {}
    foreach c [dict get $d commands] {
        if {[string match *class [dict get $c kind]] && ![llength [dict get $c constructor]] && [dict exists $ctors [dict get $c name]]} {
            dict set c constructor [dict get $ctors [dict get $c name]]
        }
        lappend cmds $c
    }
    dict set d commands $cmds
    return $d
}

# The decoded record of a command (qualified or not) in the analyzed packages: {package P command {...}}, or {}.
proc ::tcllsp::Packages::lookup {command} {
    variable Sig
    variable Dec
    set want [string trimleft $command :]
    foreach n [lsort [array names Sig]] {
        if {![info exists Dec($n)]} {
            set Dec($n) [Decode $n]
        }
        foreach c [dict get $Dec($n) commands] {
            if {[dict get $c name] eq $want} {
                return [dict create package $n command $c]
            }
        }
    }
    return {}
}

# Every command of the analyzed packages: a list of {name kind package}, names without the leading "::".
proc ::tcllsp::Packages::commands {} {
    variable Sig
    variable Dec
    set out {}
    foreach n [lsort [array names Sig]] {
        if {![info exists Dec($n)]} {
            set Dec($n) [Decode $n]
        }
        foreach c [dict get $Dec($n) commands] {
            lappend out [list [dict get $c name] [dict get $c kind] $n]
        }
    }
    return $out
}

# name -> {status version source}
proc ::tcllsp::Packages::status {} {
    variable Sig
    variable Fail
    set out {}
    foreach r [Required] {
        set n [dict get $r name]
        if {[info exists Sig($n)]} {
            dict set out $n [list ok [dict get $Sig($n) version] [dict get $Sig($n) source]]
        } elseif {[info exists Fail($n)]} {
            dict set out $n [list failed "" ""]
        } else {
            dict set out $n [list pending "" ""]
        }
    }
    return $out
}

proc ::tcllsp::Packages::Reset {} {
    variable Sig
    variable Fail
    variable Done
    variable Dec
    variable Queue
    variable Cur
    variable IndexBuilt
    if {[dict exists $Cur chan]} {
        dict set Cur chan ""
        catch {Timeout [dict get $Cur chan]}
    }
    set Queue {}
    set Cur {}
    array unset Sig
    array unset Fail
    array unset Done
    array unset Dec
    set IndexBuilt 0
}

# Tcl: Refresh Package Index
proc ::tcllsp::Packages::Refresh {} {
    foreach r [Required] {
        set n [dict get $r name]
        foreach f [glob -nocomplain -directory [Setting packagesCacheDir ""] [regsub -all {[^A-Za-z0-9_.+-]} $n _]@*.json] {
            catch {file delete $f}
        }
    }
    SettingsChanged
}

# New settings (introspect, autoPath): scan again.
proc ::tcllsp::Packages::SettingsChanged {} {
    variable Enabled
    Reset
    if {$Enabled} {
        ScheduleNew
    }
}
