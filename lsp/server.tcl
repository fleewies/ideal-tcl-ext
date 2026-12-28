# Tcl language server for the VS Code Tcl/Tk extension.
#
# Usage: tclsh server.tcl
#
# Speaks the Language Server Protocol (JSON-RPC 2.0 with Content-Length
# framing) on stdin/stdout. Pure Tcl 8.6, no package needed.
#
# Features: document symbols, workspace symbols, go to definition, find
# references, completion, hover, and diagnostics (syntax errors such as
# unclosed braces, unknown commands, wrong number of arguments).

package require Tcl 8.6

namespace eval ::tcllsp {
    variable dir [file dirname [file normalize [info script]]]
    variable version 0.3.0
    # Docs(key) -> dict {uri text open dirty analysis}
    variable Docs
    array set Docs {}
    # qualified name -> list of document keys that define it
    variable ProcIdx
    array set ProcIdx {}
    variable DefIdx
    array set DefIdx {}
    variable NsIdx
    array set NsIdx {}
    variable XSymIdx
    array set XSymIdx {}
    # Commands known from the running interpreter (names without leading ::).
    variable runtime
    array set runtime {}
    variable settings [dict create unknownCommands 1 argumentCount 1 ignoredCommands {} maxFiles 5000 \
        packagesIntrospect 1 packagesAutoPath {} packagesCacheDir {} tclshPath {} wishPath {} hoverManualVersion 8.6]
    variable folders {}
    variable queue {}
    variable indexed 0
    variable flushId {}
    variable shutdown 0
    variable windows [expr {$::tcl_platform(platform) eq "windows"}]
}

source [file join $::tcllsp::dir json.tcl]
source [file join $::tcllsp::dir parser.tcl]
source [file join $::tcllsp::dir builtins.tcl]
source [file join $::tcllsp::dir analysis.tcl]
source [file join $::tcllsp::dir packages.tcl]
source [file join $::tcllsp::dir completion.tcl]
source [file join $::tcllsp::dir hover.tcl]
source [file join $::tcllsp::dir lint.tcl]
source [file join $::tcllsp::dir codeactions.tcl]
source [file join $::tcllsp::dir hierarchy.tcl]

proc ::tcllsp::Log {msg} {
    catch {
        puts stderr "\[tcl-lsp\] $msg"
        flush stderr
    }
}

# ------------------------------------------------------------ runtime info

proc ::tcllsp::LoadRuntimeCommands {} {
    variable runtime
    variable subcommands
    set i [interp create]
    try {
        $i eval {
            catch {package require msgcat}
            catch {package require http}
            catch {auto_load_index}
        }
        set cmds [$i eval {
            set out {}
            set todo ::
            while {[llength $todo]} {
                set todo [lassign $todo ns]
                lappend todo {*}[namespace children $ns]
                foreach c [info commands ${ns}::*] {
                    lappend out $c
                }
            }
            foreach c [array names ::auto_index] {
                lappend out $c
            }
            set out
        }]
        foreach c $cmds {
            set name [string trimleft $c :]
            if {$name ne ""} {
                set runtime($name) 1
            }
        }
        foreach c [$i eval {info commands ::*}] {
            set ens [$i eval [list namespace ensemble exists $c]]
            if {!$ens} {
                continue
            }
            set name [string trimleft $c :]
            set subs [$i eval [list namespace ensemble configure $c -subcommands]]
            if {![llength $subs]} {
                set subs [dict keys [$i eval [list namespace ensemble configure $c -map]]]
            }
            if {[llength $subs]} {
                set subcommands($name) [lsort -unique $subs]
            }
        }
    } on error msg {
        Log "runtime command list: $msg"
    } finally {
        interp delete $i
    }
}

proc ::tcllsp::IsBuiltin {name} {
    variable builtin
    variable runtime
    set n [string trimleft $name :]
    expr {[info exists builtin($n)] || [info exists runtime($n)]}
}

# ------------------------------------------------------------ URIs, paths

proc ::tcllsp::UriToPath {uri} {
    if {![regexp {^file://([^/]*)(/.*)?$} $uri -> host path]} {
        return {}
    }
    set bytes [encoding convertto utf-8 $path]
    set bytes [string map {\\ \\\\ \[ \\\[ \$ \\\$} $bytes]
    set bytes [subst -nocommands -novariables [regsub -all {%([0-9A-Fa-f]{2})} $bytes {\\x\1}]]
    set path [encoding convertfrom utf-8 $bytes]
    if {$host ne "" && $host ne "localhost"} {
        return //$host$path
    }
    if {[regexp {^/[A-Za-z]:} $path]} {
        set path [string range $path 1 end]
    }
    return $path
}

proc ::tcllsp::PathToUri {path} {
    set path [string map {\\ /} $path]
    set prefix file://
    if {[string match //* $path]} {
        regexp {^//([^/]*)(.*)$} $path -> host path
        append prefix $host
    } elseif {[regexp {^([A-Za-z]):(.*)$} $path -> drive rest]} {
        set path /[string tolower $drive]:$rest
    }
    set out {}
    foreach b [split [encoding convertto utf-8 $path] {}] {
        if {[regexp {[A-Za-z0-9/._~-]} $b]} {
            append out $b
        } else {
            scan $b %c code
            append out [format %%%02X $code]
        }
    }
    return $prefix$out
}

proc ::tcllsp::Key {uri} {
    variable windows
    set path [UriToPath $uri]
    if {$path eq ""} {
        return $uri
    }
    return [PathKey $path]
}

proc ::tcllsp::PathKey {path} {
    variable windows
    set p [string map {\\ /} [file normalize $path]]
    if {$windows} {
        set p [string tolower $p]
    }
    return $p
}

# ------------------------------------------------------------ documents

proc ::tcllsp::SetDoc {key uri text open} {
    variable Docs
    set dirty 1
    set analysis {}
    if {[info exists Docs($key)]} {
        set analysis [dict get $Docs($key) analysis]
    }
    # Read CRLF as LF like Tcl does, so a backslash before CRLF continues the command
    set eol [expr {[string first \r\n $text] >= 0 ? "\r\n" : "\n"}]
    set text [string map {\r\n \n} $text]
    set Docs($key) [dict create uri $uri text $text eol $eol open $open dirty 1 analysis $analysis]
    Packages::DocChanged $key $uri $text
}

proc ::tcllsp::Ensure {key} {
    variable Docs
    if {![info exists Docs($key)]} {
        return 0
    }
    if {[dict get $Docs($key) dirty]} {
        set text [dict get $Docs($key) text]
        if {[catch {Analyze $text} a]} {
            # This document alone goes without results, not the workspace
            Log "analysis of [dict get $Docs($key) uri] failed: $a\n$::errorInfo"
            set a [Analyze {}]
        }
        # Lint while the parsed ranges are still cached
        if {[dict get $Docs($key) open]} {
            set l [lint::Collect $text]
            if {$l ne "-"} {
                dict set a lint $l
            }
        }
        set ::tclparse::memoOn 0
        ::tclparse::MemoReset
        # Procs by qualified name, so lookups do not scan every proc of the file
        set by {}
        foreach p [dict get $a procs] {
            dict lappend by [dict get $p qname] $p
        }
        dict set a procsBy $by
        Unindex $key
        dict set Docs($key) analysis $a
        dict set Docs($key) dirty 0
        set ::tcllsp::HierIdxOk 0
        Reindex $key
    }
    return 1
}

proc ::tcllsp::Unindex {key} {
    variable Docs
    variable ProcIdx
    variable DefIdx
    variable NsIdx
    variable XSymIdx
    set a [dict get $Docs($key) analysis]
    if {$a eq ""} {
        return
    }
    foreach p [dict get $a procs] {
        set q [dict get $p qname]
        Drop ProcIdx $q $key
        Drop NsIdx [NsOf $q] $key
    }
    foreach q [dict get $a defined] {
        Drop DefIdx $q $key
    }
    foreach d [dict get $a nsdefs] {
        Drop NsIdx [lindex $d 0] $key
    }
    foreach x [dict get $a xsyms] {
        Drop XSymIdx [lindex $x 0] $key
    }
}

proc ::tcllsp::Drop {arrName name key} {
    upvar #0 ::tcllsp::$arrName arr
    if {[info exists arr($name)]} {
        set i [lsearch -exact $arr($name) $key]
        if {$i >= 0} {
            set arr($name) [lreplace $arr($name) $i $i]
        }
        if {![llength $arr($name)]} {
            unset arr($name)
        }
    }
}

proc ::tcllsp::Add {arrName name key} {
    upvar #0 ::tcllsp::$arrName arr
    if {![info exists arr($name)] || $key ni $arr($name)} {
        lappend arr($name) $key
    }
}

proc ::tcllsp::Reindex {key} {
    variable Docs
    set a [dict get $Docs($key) analysis]
    foreach p [dict get $a procs] {
        set q [dict get $p qname]
        Add ProcIdx $q $key
        Add NsIdx [NsOf $q] $key
    }
    foreach q [dict get $a defined] {
        Add DefIdx $q $key
    }
    foreach d [dict get $a nsdefs] {
        Add NsIdx [lindex $d 0] $key
    }
    foreach x [dict get $a xsyms] {
        Add XSymIdx [lindex $x 0] $key
    }
}

proc ::tcllsp::RemoveDoc {key} {
    variable Docs
    if {[info exists Docs($key)]} {
        Ensure $key
        Unindex $key
        unset Docs($key)
        set ::tcllsp::HierIdxOk 0
    }
    Packages::DocRemoved $key
}

proc ::tcllsp::ReadFile {path} {
    set f [open $path r]
    try {
        fconfigure $f -encoding utf-8
        return [read $f]
    } finally {
        close $f
    }
}

# ------------------------------------------------------------ workspace scan

proc ::tcllsp::ScanFolder {dir varName depth} {
    upvar 1 $varName files
    variable settings
    if {$depth > 20 || [llength $files] >= [dict get $settings maxFiles]} {
        return
    }
    foreach f [lsort [glob -nocomplain -directory $dir -types {f} -- *.tcl *.tk *.tm *.itcl *.itk]] {
        if {[llength $files] >= [dict get $settings maxFiles]} {
            return
        }
        lappend files $f
    }
    foreach d [lsort [glob -nocomplain -directory $dir -types {d} -- *]] {
        if {[file tail $d] in {.git .svn .hg node_modules .vscode-test __pycache__}} {
            continue
        }
        ScanFolder $d files [expr {$depth + 1}]
    }
}

proc ::tcllsp::StartIndexing {} {
    variable folders
    variable queue
    set files {}
    foreach dir $folders {
        if {[file isdirectory $dir]} {
            ScanFolder $dir files 0
        }
    }
    set queue $files
    Log "indexing [llength $files] file(s)"
    after idle ::tcllsp::IndexStep
}

proc ::tcllsp::IndexStep {} {
    variable queue
    variable indexed
    variable Docs
    # Index for at most 30 ms at a time so that requests are answered meanwhile
    set stop [expr {[clock milliseconds] + 30}]
    while {[llength $queue] && [clock milliseconds] < $stop} {
        set queue [lassign $queue path]
        set key [PathKey $path]
        if {[info exists Docs($key)] && [dict get $Docs($key) open]} {
            continue
        }
        if {[catch {
            if {[file size $path] > 2000000} {
                continue
            }
            SetDoc $key [PathToUri $path] [ReadFile $path] 0
            Ensure $key
        } msg]} {
            Log "cannot index $path: $msg"
        }
    }
    if {[llength $queue]} {
        after 0 ::tcllsp::IndexStep
    } else {
        set indexed 1
        Log "indexing done"
        Notify tcl/indexed [json::obj files [llength [array names Docs]]]
        Packages::Start
        ScheduleFlush 0
    }
}

# ------------------------------------------------------------ positions

proc ::tcllsp::Pos {a offset} {
    set starts [dict get $a lineStarts]
    set lo 0
    set hi [expr {[llength $starts] - 1}]
    while {$lo < $hi} {
        set mid [expr {($lo + $hi + 1) / 2}]
        if {[lindex $starts $mid] <= $offset} {
            set lo $mid
        } else {
            set hi [expr {$mid - 1}]
        }
    }
    return [json::obj line $lo character [expr {$offset - [lindex $starts $lo]}]]
}

proc ::tcllsp::Range {a start end} {
    json::obj start [Pos $a $start] end [Pos $a $end]
}

proc ::tcllsp::Offset {a text pos} {
    set line [dict get $pos line]
    set ch [dict get $pos character]
    set starts [dict get $a lineStarts]
    if {$line >= [llength $starts]} {
        return [string length $text]
    }
    set o [expr {[lindex $starts $line] + $ch}]
    set next [expr {$line + 1 < [llength $starts] ? [lindex $starts $line+1] - 1 : [string length $text]}]
    return [expr {min($o, $next)}]
}

proc ::tcllsp::Location {key start end} {
    variable Docs
    set a [dict get $Docs($key) analysis]
    json::obj uri [json::str [dict get $Docs($key) uri]] range [Range $a $start $end]
}

# Innermost scope {start end ns proc class} and its variables at offset.
proc ::tcllsp::ScopeAt {a offset} {
    set best 0
    set bestLen inf
    set i 0
    foreach s [dict get $a scopes] {
        lassign $s st en
        if {$st <= $offset && $offset <= $en && $en - $st < $bestLen} {
            set best $i
            set bestLen [expr {$en - $st}]
        }
        incr i
    }
    return [list [lindex [dict get $a scopes] $best] [lindex [dict get $a vars] $best]]
}

# ------------------------------------------------------------ resolution

# Returns {qname kind} for a command name used in namespace ns (kind: proc,
# class, defined, builtin), or {} when unknown.
proc ::tcllsp::FindCommand {name ns class imports} {
    variable ProcIdx
    variable DefIdx
    variable runtime
    set cands {}
    if {[string match ::* $name]} {
        lappend cands [Qualify :: $name]
    } else {
        if {$class ne ""} {
            lappend cands ${class}::$name
        }
        if {$ns ne "::"} {
            lappend cands [Qualify $ns $name]
        }
        if {[string first :: $name] < 0} {
            foreach imp $imports {
                lassign $imp ins pat
                if {$ins eq $ns && [string match [namespace tail $pat] $name]} {
                    lappend cands [NsOf $pat]::$name
                }
            }
        }
        lappend cands ::$name
    }
    foreach q $cands {
        regsub -all {:::+} $q :: q
        if {[info exists ProcIdx($q)]} {
            return [list $q [ProcKind $q]]
        }
        if {[info exists DefIdx($q)]} {
            return [list $q defined]
        }
        if {[info exists runtime([string trimleft $q :])]} {
            return [list $q builtin]
        }
    }
    if {[IsBuiltin $name]} {
        return [list [Qualify :: $name] builtin]
    }
    return {}
}

proc ::tcllsp::ProcDefs {qname} {
    variable ProcIdx
    variable Docs
    set out {}
    if {![info exists ProcIdx($qname)]} {
        return {}
    }
    foreach key $ProcIdx($qname) {
        foreach p [dict get $Docs($key) analysis procsBy $qname] {
            lappend out [list $key $p]
        }
    }
    return $out
}

proc ::tcllsp::ProcKind {qname} {
    set kind proc
    foreach kp [ProcDefs $qname] {
        set kind [dict get [lindex $kp 1] kind]
        if {$kind eq "class"} {
            break
        }
    }
    return $kind
}

# The word under the cursor: {name start end isVar}.
proc ::tcllsp::TokenAt {text offset} {
    set s $offset
    while {$s > 0 && [regexp {[A-Za-z0-9_:]} [string index $text [expr {$s - 1}]]]} {
        incr s -1
    }
    set e $offset
    while {[regexp {[A-Za-z0-9_:]} [string index $text $e]]} {
        incr e
    }
    set tok [string range $text $s [expr {$e - 1}]]
    set isVar [expr {$s > 0 && [string index $text [expr {$s - 1}]] eq "\$"}]
    return [list $tok $s $e $isVar]
}

# Resolves the command at a position: {qname kind start end} or {}.
proc ::tcllsp::CommandAt {key pos} {
    variable Docs
    if {![Ensure $key]} {
        return {}
    }
    set doc $Docs($key)
    set a [dict get $doc analysis]
    set text [dict get $doc text]
    set offset [Offset $a $text $pos]
    # A recorded call (exact range, its own namespace) wins.
    foreach c [dict get $a calls] {
        lassign $c name ns s e argc class
        if {$s <= $offset && $offset <= $e} {
            set r [FindCommand $name $ns $class [dict get $a imports]]
            if {$r ne ""} {
                return [list {*}$r $s $e]
            }
        }
    }
    lassign [TokenAt $text $offset] tok s e isVar
    if {$tok eq "" || $isVar} {
        return {}
    }
    lassign [ScopeAt $a $offset] scope
    lassign $scope - - ns - class
    set r [FindCommand $tok $ns $class [dict get $a imports]]
    if {$r ne ""} {
        return [list {*}$r $s $e]
    }
    # Fallback: a proc or method with this name anywhere (callbacks, methods).
    variable ProcIdx
    set tail [namespace tail $tok]
    foreach q [lsort [array names ProcIdx]] {
        if {[namespace tail $q] eq $tail} {
            return [list $q [ProcKind $q] $s $e]
        }
    }
    return {}
}

# ------------------------------------------------------------ diagnostics

proc ::tcllsp::ArgRange {argspec} {
    if {[catch {llength $argspec} n]} {
        return {}
    }
    set min 0
    set max 0
    set i 0
    foreach a $argspec {
        incr i
        if {[catch {llength $a} len]} {
            return {}
        }
        if {$i == $n && $a eq "args"} {
            set max -1
            break
        }
        incr max
        if {$len < 2} {
            set min $max
        }
    }
    return [list $min $max]
}

proc ::tcllsp::Usage {name argspec} {
    set parts [list $name]
    foreach a $argspec {
        if {$a eq "args" && [lindex $argspec end] eq "args"} {
            lappend parts "?arg ...?"
        } elseif {[llength $a] > 1} {
            lappend parts "?[lindex $a 0]?"
        } else {
            lappend parts $a
        }
    }
    join $parts " "
}

proc ::tcllsp::Diagnostics {key} {
    variable Docs
    variable settings
    variable indexed
    variable NsIdx
    variable builtin
    Ensure $key
    set a [dict get $Docs($key) analysis]
    # Items {start end message severity code}; lint::Finish adds the lint checks and renders them.
    set out {}
    foreach e [dict get $a errors] {
        lassign $e s t msg sev
        lappend out [list $s $t $msg $sev TCL001]
    }
    set checkUnknown [expr {$indexed && [dict get $settings unknownCommands]}]
    set checkArgs [dict get $settings argumentCount]
    if {!$checkUnknown && !$checkArgs} {
        return [lint::Finish $key $a [dict get $Docs($key) text] $out]
    }
    set imports [dict get $a imports]
    # Objects created by "SomeClass obj" in this document.
    set objects {}
    foreach oc [dict get $a objcands] {
        lassign $oc cname ns obj
        set r [FindCommand $cname $ns {} $imports]
        if {[lindex $r 1] eq "class"} {
            dict set objects [Qualify $ns $obj] 1
        }
    }
    set ignored [dict get $settings ignoredCommands]
    # The same name is called many times in a file: resolve it once
    set found {}
    foreach c [dict get $a calls] {
        lassign $c name ns s e argc class strict
        set fk [list $name $ns $class]
        if {![dict exists $found $fk]} {
            dict set found $fk [FindCommand $name $ns $class $imports]
        }
        set r [dict get $found $fk]
        if {$r eq ""} {
            if {!$checkUnknown || !$strict} {
                continue
            }
            if {![regexp {^(::)?[A-Za-z_][A-Za-z0-9_]*(::[A-Za-z_][A-Za-z0-9_]*)*$} $name]} {
                continue
            }
            set q [Qualify $ns $name]
            if {[dict exists $objects $q] || [dict exists $objects ::$name]} {
                continue
            }
            if {[string first :: [string trimleft $name :]] >= 0 && ![info exists NsIdx([NsOf $q])]} {
                # A namespace this workspace does not define: an external package.
                continue
            }
            set skip 0
            foreach imp $imports {
                set pns [NsOf [lindex $imp 1]]
                if {![info exists NsIdx($pns)] && [string match [namespace tail [lindex $imp 1]] $name]} {
                    set skip 1
                }
            }
            foreach pat $ignored {
                if {[string match $pat $name] || [string match $pat [string trimleft $q :]]} {
                    set skip 1
                }
            }
            if {!$skip} {
                lappend out [list $s $e "unknown command \"$name\"" 2 TCL005]
            }
            continue
        }
        if {!$checkArgs || $argc < 0} {
            continue
        }
        lassign $r qname kind
        if {$kind in {proc method}} {
            set ok 0
            set usage {}
            set defs [ProcDefs $qname]
            foreach kp $defs {
                set p [lindex $kp 1]
                set rg [ArgRange [dict get $p args]]
                if {$rg eq ""} {
                    set ok 1
                    break
                }
                lassign $rg min max
                if {$argc >= $min && ($max < 0 || $argc <= $max)} {
                    set ok 1
                    break
                }
                lappend usage [Usage $name [dict get $p args]]
            }
            if {!$ok && [llength $defs]} {
                lappend out [list $s $e "wrong # args: should be \"[lindex $usage 0]\"" 2 TCL003]
            }
        } elseif {$kind eq "builtin"} {
            set n [string trimleft $name :]
            if {[info exists builtin($n)]} {
                lassign $builtin($n) min max synopsis
                if {$min ne "-" && ($argc < $min || ($max >= 0 && $argc > $max))} {
                    lappend out [list $s $e "wrong # args: should be \"[lindex [split $synopsis |] 0]\"" 2 TCL003]
                }
            }
        }
    }
    return [lint::Finish $key $a [dict get $Docs($key) text] $out]
}

proc ::tcllsp::ScheduleFlush {{delay 250}} {
    variable flushId
    after cancel $flushId
    set flushId [after $delay ::tcllsp::Flush]
}

proc ::tcllsp::Flush {} {
    variable Docs
    foreach key [array names Docs] {
        Ensure $key
    }
    foreach key [array names Docs] {
        if {[dict get $Docs($key) open]} {
            Publish $key
        }
    }
}

proc ::tcllsp::Publish {key} {
    variable Docs
    if {[catch {Diagnostics $key} diags]} {
        Log "diagnostics failed: $diags\n$::errorInfo"
        set diags {}
    }
    Notify textDocument/publishDiagnostics \
        [json::obj uri [json::str [dict get $Docs($key) uri]] diagnostics [json::arr $diags]]
    if {[catch {lint::Request $key} err]} {
        Log "lint request failed: $err"
    }
}

# ------------------------------------------------------------ features

# Where the class of an oo::define / oo::objdefine node is created, when it
# is not in this document: "oo::define · file.tcl:12".
proc ::tcllsp::ClassOrigin {key sym} {
    variable Docs
    set detail [dict get $sym detail]
    if {![dict exists $sym qname]} {
        return $detail
    }
    set here {}
    set there {}
    foreach kp [ProcDefs [dict get $sym qname]] {
        lassign $kp k p
        if {[dict get $p kind] ne "class"} {
            continue
        }
        if {$k eq $key} {
            return $detail
        }
        lappend there $k $p
    }
    if {![llength $there]} {
        return $detail
    }
    lassign $there k p
    set pa [dict get $Docs($k) analysis]
    set line [expr {[lsearch -bisect -integer [dict get $pa lineStarts] [dict get $p nameStart]] + 1}]
    set file [file tail [UriToPath [dict get $Docs($k) uri]]]
    return "$detail \u00b7 ${file}:$line"
}

proc ::tcllsp::SymbolJson {a sym {key {}}} {
    set children {}
    foreach c [dict get $sym children] {
        lappend children [SymbolJson $a $c $key]
    }
    set name [dict get $sym name]
    if {$name eq ""} {
        set name {{}}
    }
    set detail [dict get $sym detail]
    if {$key ne "" && [dict exists $sym qname] && $detail in {oo::define oo::objdefine}} {
        set detail [ClassOrigin $key $sym]
    }
    json::obj name [json::str $name] detail [json::str $detail] \
        kind [dict get $sym kind] \
        range [Range $a [dict get $sym start] [dict get $sym end]] \
        selectionRange [Range $a [dict get $sym selStart] [dict get $sym selEnd]] \
        children [json::arr $children]
}

proc ::tcllsp::DocumentSymbols {params} {
    variable Docs
    set key [Key [dict get $params textDocument uri]]
    if {![Ensure $key]} {
        return null
    }
    set a [dict get $Docs($key) analysis]
    set out {}
    foreach s [dict get $a symbols] {
        lappend out [SymbolJson $a $s $key]
    }
    return [json::arr $out]
}

# Workspace symbol query match: the characters of the query in order,
# case ignored ("gper" finds geo::perimeter), as VS Code filters them.
proc ::tcllsp::QueryPattern {query} {
    set pat *
    foreach c [split $query ""] {
        if {[string is space $c]} {
            continue
        }
        if {$c in {* ? [ ] \\}} {
            set c \\$c
        }
        append pat $c*
    }
    return $pat
}

proc ::tcllsp::WorkspaceSymbols {params} {
    variable ProcIdx
    variable XSymIdx
    variable Docs
    set pat [QueryPattern [dict get $params query]]
    set out {}
    set names [lsort -unique [concat [array names ProcIdx] [array names XSymIdx]]]
    foreach q $names {
        set name [string trimleft $q :]
        if {![string match -nocase $pat $name]} {
            continue
        }
        set locs {}
        foreach kp [ProcDefs $q] {
            lassign $kp key p
            lappend locs $key [dict get {proc 12 method 6 class 5} [dict get $p kind]] \
                [dict get $p nameStart] [dict get $p nameEnd]
        }
        if {[info exists XSymIdx($q)]} {
            foreach key $XSymIdx($q) {
                foreach x [dict get $Docs($key) analysis xsyms] {
                    lassign $x xq kind s e
                    if {$xq eq $q} {
                        lappend locs $key $kind $s $e
                    }
                }
            }
        }
        foreach {key kind s e} $locs {
            lappend out [json::obj name [json::str $name] kind $kind \
                location [Location $key $s $e] \
                containerName [json::str [string trimleft [NsOf $q] :]]]
        }
        if {[llength $out] >= 500} {
            break
        }
    }
    return [json::arr $out]
}

proc ::tcllsp::Definition {params} {
    set key [Key [dict get $params textDocument uri]]
    set r [CommandAt $key [dict get $params position]]
    if {$r eq ""} {
        return null
    }
    set out {}
    foreach kp [ProcDefs [lindex $r 0]] {
        lassign $kp k p
        lappend out [Location $k [dict get $p nameStart] [dict get $p nameEnd]]
    }
    if {![llength $out]} {
        return null
    }
    return [json::arr $out]
}

proc ::tcllsp::References {params} {
    variable Docs
    set key [Key [dict get $params textDocument uri]]
    set r [CommandAt $key [dict get $params position]]
    if {$r eq "" || [lindex $r 1] eq "builtin"} {
        if {$r eq ""} {
            return null
        }
    }
    set target [lindex $r 0]
    set includeDecl 1
    if {[dict exists $params context includeDeclaration]} {
        set includeDecl [dict get $params context includeDeclaration]
    }
    set out {}
    set seen {}
    if {$includeDecl} {
        foreach kp [ProcDefs $target] {
            lassign $kp k p
            lappend out [Location $k [dict get $p nameStart] [dict get $p nameEnd]]
            dict set seen $k,[dict get $p nameStart] 1
        }
    }
    foreach k [lsort [array names Docs]] {
        Ensure $k
        set a [dict get $Docs($k) analysis]
        set imports [dict get $a imports]
        foreach c [dict get $a calls] {
            lassign $c name ns s e argc class
            # Cheap filter before resolving.
            if {[namespace tail $name] ne [namespace tail $target]} {
                continue
            }
            if {[dict exists $seen $k,$s]} {
                continue
            }
            if {[lindex [FindCommand $name $ns $class $imports] 0] eq $target} {
                lappend out [Location $k $s $e]
                dict set seen $k,$s 1
            }
        }
    }
    return [json::arr $out]
}

proc ::tcllsp::HoverText {r} {
    variable builtin
    lassign $r qname kind
    set name [string trimleft $qname :]
    switch -- $kind {
        builtin {
            if {[info exists builtin($name)]} {
                lassign $builtin($name) min max synopsis group
                set lines {}
                foreach s [split $synopsis |] {
                    lappend lines [string trim $s]
                }
                return "```tcl\n[join $lines \n]\n```\n\n[dict get {tcl Tcl tk Tk tdom tDOM custom Custom} $group] built-in command"
            }
            return "```tcl\n$name\n```\n\nTcl built-in command"
        }
        defined {
            return "```tcl\n$name\n```\n\nCommand created at run time (alias, object, handle ...)"
        }
    }
    set parts {}
    foreach kp [ProcDefs $qname] {
        lassign $kp key p
        set head [dict get $p kind]
        if {$head eq "class"} {
            set sig "class $name"
        } else {
            set sig "$head $name {[dict get $p args]}"
        }
        lappend parts [HoverDocs::Card [list $sig] [HoverDocs::CleanComment [dict get $p cmt]] "_[file tail $key]_"]
    }
    return [join $parts "\n\n---\n\n"]
}

proc ::tcllsp::Hover {params} {
    variable Docs
    set key [Key [dict get $params textDocument uri]]
    set r [CommandAt $key [dict get $params position]]
    if {![info exists Docs($key)]} {
        return null
    }
    set a [dict get $Docs($key) analysis]
    set text [dict get $Docs($key) text]
    # Sub-commands, options, package commands and documented built-ins (lsp/hover.tcl).
    set x [HoverDocs::At $a $text [Offset $a $text [dict get $params position]] $r]
    if {$x ne ""} {
        lassign $x md s e
        return [json::obj contents [json::obj kind [json::str markdown] value [json::str $md]] range [Range $a $s $e]]
    }
    if {$r eq ""} {
        return null
    }
    set md [HoverText $r]
    if {$md eq ""} {
        return null
    }
    return [json::obj contents [json::obj kind [json::str markdown] value [json::str $md]] \
                range [Range $a [lindex $r 2] [lindex $r 3]]]
}

proc ::tcllsp::CompletionItem {label kind detail doc editRange} {
    set fields [list label [json::str $label] kind $kind]
    if {$detail ne ""} {
        lappend fields detail [json::str $detail]
    }
    if {$doc ne ""} {
        lappend fields documentation [json::obj kind [json::str markdown] value [json::str $doc]]
    }
    if {$editRange ne ""} {
        lappend fields textEdit [json::obj range $editRange newText [json::str $label]] \
            filterText [json::str $label]
    }
    json::obj {*}$fields
}

proc ::tcllsp::Completion {params} {
    variable Docs
    variable builtin
    variable runtime
    variable subcommands
    variable ProcIdx
    set key [Key [dict get $params textDocument uri]]
    if {![Ensure $key]} {
        return null
    }
    set doc $Docs($key)
    set a [dict get $doc analysis]
    set text [dict get $doc text]
    set offset [Offset $a $text [dict get $params position]]
    set ls [expr {[string last \n $text [expr {$offset - 1}]] + 1}]
    set pre [string range $text $ls [expr {$offset - 1}]]
    lassign [ScopeAt $a $offset] scope vars
    lassign $scope - - ns proc class
    set items {}

    # $variable
    if {[regexp {\$\{?([A-Za-z0-9_:]*)$} $pre -> partial]} {
        set start [expr {$offset - [string length $partial]}]
        set rg [Range $a $start $offset]
        foreach v [lsort -unique $vars] {
            lappend items [CompletionItem $v 6 variable {} $rg]
        }
        return [json::obj isIncomplete false items [json::arr $items]]
    }

    # Sub-commands, options and methods of the command being typed (lsp/completion.tcl).
    set r [Comp::Complete $a $text $offset $ns [Comp::ClassAt $proc $class]]
    if {$r ne ""} {
        return $r
    }

    # Start of the current command on this line.
    set base 0
    set stack {}
    set len [string length $pre]
    for {set i 0} {$i < $len} {incr i} {
        set c [string index $pre $i]
        switch -- $c {
            "\\" {incr i}
            "\[" - "\{" {lappend stack $i}
            "\]" - "\}" {set stack [lrange $stack 0 end-1]}
            ";" {set base [expr {$i + 1}]}
        }
    }
    if {[llength $stack] && [lindex $stack end] + 1 > $base} {
        set base [expr {[lindex $stack end] + 1}]
    }
    set seg [string trimleft [string range $pre $base end]]

    if {[regexp {^[A-Za-z0-9_:]*$} $seg]} {
        set start [expr {$offset - [string length $seg]}]
        set rg [Range $a $start $offset]
        set seen {}
        foreach q [lsort [array names ProcIdx]] {
            set defs [ProcDefs $q]
            set p [lindex $defs 0 1]
            if {[dict get $p kind] eq "method"} {
                continue
            }
            set qns [NsOf $q]
            if {$qns eq $ns || $qns eq "::"} {
                set label [namespace tail $q]
            } elseif {[string match ${ns}::* $q] && $ns ne "::"} {
                set label [string range $q [string length ${ns}::] end]
            } else {
                set label [string trimleft $q :]
            }
            if {[dict exists $seen $label]} {
                continue
            }
            dict set seen $label 1
            set kind [expr {[dict get $p kind] eq "class" ? 7 : 3}]
            set detail [expr {$kind == 7 ? "class" : "proc [Usage $label [dict get $p args]]"}]
            lappend items [CompletionItem $label $kind $detail [dict get $p cmt] $rg]
        }
        foreach n [lsort [array names builtin]] {
            if {[dict exists $seen $n]} {
                continue
            }
            dict set seen $n 1
            set synopsis [lindex $builtin($n) 2]
            lappend items [CompletionItem $n 14 [string trim [lindex [split $synopsis |] 0]] {} $rg]
        }
        foreach n [lsort [array names runtime]] {
            if {[dict exists $seen $n] || [string match tcl::* $n] || [string match *::* $n] && ![string match *::* $seg]} {
                continue
            }
            dict set seen $n 1
            lappend items [CompletionItem $n 3 {} {} $rg]
        }
        lappend items {*}[Comp::CommandItems $seen $seg $rg]
        return [json::obj isIncomplete false items [json::arr $items]]
    }

    return [json::obj isIncomplete false items [json::arr {}]]
}

proc ::tcllsp::SignatureHelp {params} {
    variable Docs
    set key [Key [dict get $params textDocument uri]]
    if {![Ensure $key]} {
        return null
    }
    set a [dict get $Docs($key) analysis]
    set text [dict get $Docs($key) text]
    set offset [Offset $a $text [dict get $params position]]
    lassign [ScopeAt $a $offset] scope
    lassign $scope - - ns proc class
    return [Comp::Signature $a $text $offset $ns [Comp::ClassAt $proc $class]]
}

# ------------------------------------------------------------ protocol

proc ::tcllsp::Send {json} {
    set bytes [encoding convertto utf-8 $json]
    puts -nonewline stdout "Content-Length: [string length $bytes]\r\n\r\n$bytes"
    flush stdout
}

proc ::tcllsp::IdJson {id} {
    if {[string is entier -strict $id]} {
        return $id
    }
    return [json::str $id]
}

proc ::tcllsp::Respond {id result} {
    Send [json::obj jsonrpc [json::str 2.0] id [IdJson $id] result $result]
}

proc ::tcllsp::RespondError {id code message} {
    Send [json::obj jsonrpc [json::str 2.0] id [IdJson $id] \
              error [json::obj code $code message [json::str $message]]]
}

proc ::tcllsp::Notify {method params} {
    Send [json::obj jsonrpc [json::str 2.0] method [json::str $method] params $params]
}

proc ::tcllsp::ApplySettings {s} {
    variable settings
    set old $settings
    foreach k {unknownCommands argumentCount ignoredCommands maxFiles
        packagesIntrospect packagesAutoPath packagesCacheDir tclshPath wishPath hoverManualVersion} {
        if {[dict exists $s $k]} {
            dict set settings $k [dict get $s $k]
        }
    }
    foreach k {packagesIntrospect packagesAutoPath tclshPath wishPath} {
        if {[dict get $old $k] ne [dict get $settings $k]} {
            Packages::SettingsChanged
            break
        }
    }
    lint::Configure $s
    lint::Reset
}

proc ::tcllsp::Initialize {params} {
    variable folders
    variable version
    set folders {}
    if {[dict exists $params workspaceFolders] && [llength [dict get $params workspaceFolders]]} {
        foreach f [dict get $params workspaceFolders] {
            set p [UriToPath [dict get $f uri]]
            if {$p ne ""} {
                lappend folders $p
            }
        }
    } elseif {[dict exists $params rootUri] && [dict get $params rootUri] ne ""} {
        lappend folders [UriToPath [dict get $params rootUri]]
    }
    if {[dict exists $params initializationOptions]} {
        ApplySettings [dict get $params initializationOptions]
    }
    json::obj capabilities [json::obj \
        textDocumentSync [json::obj openClose true change 1 save true] \
        documentSymbolProvider true \
        workspaceSymbolProvider true \
        definitionProvider true \
        referencesProvider true \
        hoverProvider true \
        callHierarchyProvider true \
        typeHierarchyProvider true \
        codeActionProvider [json::obj codeActionKinds [json::strs [list quickfix source]]] \
        completionProvider [json::obj triggerCharacters [json::strs [list \$ : { } - .]]] \
        signatureHelpProvider [json::obj triggerCharacters [json::strs [list { } -]] retriggerCharacters [json::strs [list { }]]]] \
        serverInfo [json::obj name [json::str tcl-lsp] version [json::str $version]]
}

proc ::tcllsp::Handle {msg} {
    variable Docs
    variable shutdown
    set method [expr {[dict exists $msg method] ? [dict get $msg method] : ""}]
    set params [expr {[dict exists $msg params] ? [dict get $msg params] : {}}]
    set isRequest [dict exists $msg id]
    set id [expr {$isRequest ? [dict get $msg id] : ""}]
    if {$method eq ""} {
        # A response to a request of ours: none are sent.
        return
    }
    set code [catch {
        switch -- $method {
            initialize {set result [Initialize $params]}
            initialized {LoadRuntimeCommands; StartIndexing}
            shutdown {set shutdown 1; set result null}
            exit {exit [expr {$shutdown ? 0 : 1}]}
            textDocument/didOpen {
                set td [dict get $params textDocument]
                SetDoc [Key [dict get $td uri]] [dict get $td uri] [dict get $td text] 1
                ScheduleFlush 0
            }
            textDocument/didChange {
                set uri [dict get $params textDocument uri]
                set key [Key $uri]
                set text [dict get [lindex [dict get $params contentChanges] end] text]
                SetDoc $key $uri $text 1
                ScheduleFlush
            }
            textDocument/didClose {
                set uri [dict get $params textDocument uri]
                set key [Key $uri]
                if {[info exists Docs($key)]} {
                    dict set Docs($key) open 0
                    lint::Forget $key
                    Notify textDocument/publishDiagnostics [json::obj uri [json::str $uri] diagnostics {[]}]
                    # Back to the version on disk (or out of the index).
                    set path [UriToPath $uri]
                    if {$path ne "" && [file isfile $path]} {
                        SetDoc $key $uri [ReadFile $path] 0
                    } else {
                        RemoveDoc $key
                    }
                    ScheduleFlush
                }
            }
            textDocument/didSave {
                catch {lint::Request [Key [dict get $params textDocument uri]] 1}
            }
            workspace/didChangeWatchedFiles {
                foreach ch [dict get $params changes] {
                    set uri [dict get $ch uri]
                    set key [Key $uri]
                    if {[info exists Docs($key)] && [dict get $Docs($key) open]} {
                        continue
                    }
                    set path [UriToPath $uri]
                    if {[dict get $ch type] == 3 || $path eq "" || ![file isfile $path]} {
                        RemoveDoc $key
                    } else {
                        SetDoc $key $uri [ReadFile $path] 0
                    }
                }
                ScheduleFlush
            }
            workspace/didChangeConfiguration {
                if {[dict exists $params settings]} {
                    ApplySettings [dict get $params settings]
                }
                ScheduleFlush 0
            }
            textDocument/documentSymbol {set result [DocumentSymbols $params]}
            workspace/symbol {set result [WorkspaceSymbols $params]}
            textDocument/definition {set result [Definition $params]}
            textDocument/references {set result [References $params]}
            textDocument/hover {set result [Hover $params]}
            textDocument/completion {set result [Completion $params]}
            textDocument/signatureHelp {set result [SignatureHelp $params]}
            textDocument/codeAction {set result [codeactions::Request $params]}
            textDocument/prepareCallHierarchy {set result [PrepareCallHierarchy $params]}
            callHierarchy/incomingCalls {set result [IncomingCalls $params]}
            callHierarchy/outgoingCalls {set result [OutgoingCalls $params]}
            textDocument/prepareTypeHierarchy {set result [PrepareTypeHierarchy $params]}
            typeHierarchy/supertypes {set result [Supertypes $params]}
            typeHierarchy/subtypes {set result [Subtypes $params]}
            tcl/packages {set result [Packages::signatures]}
            tcl/packages/refresh {Packages::Refresh}
            default {
                if {$isRequest} {
                    RespondError $id -32601 "method not found: $method"
                }
                return
            }
        }
    } err opts]
    if {$code == 2} {
        # `return` above: an unknown method, already answered.
        return
    }
    if {$code} {
        Log "$method failed: $err\n[dict get $opts -errorinfo]"
        if {$isRequest} {
            RespondError $id -32603 $err
        }
        return
    }
    if {$isRequest} {
        if {![info exists result]} {
            set result null
        }
        Respond $id $result
    }
}

proc ::tcllsp::Readable {} {
    variable headers
    if {[catch {gets stdin line} n] || $n < 0} {
        if {[eof stdin]} {
            exit 0
        }
        return
    }
    set line [string trimright $line \r]
    if {$line ne ""} {
        if {[regexp -nocase {^content-length:\s*([0-9]+)} $line -> len]} {
            set headers(len) $len
        }
        return
    }
    if {![info exists headers(len)]} {
        return
    }
    set len $headers(len)
    unset headers(len)
    set body [read stdin $len]
    if {[string length $body] < $len} {
        exit 0
    }
    if {[catch {json::decode [encoding convertfrom utf-8 $body]} msg]} {
        Log "bad message: $msg"
        return
    }
    Handle $msg
}

proc ::tcllsp::Main {} {
    fconfigure stdin -translation binary -blocking 1
    fconfigure stdout -translation binary
    fileevent stdin readable ::tcllsp::Readable
    vwait forever
}

if {[info exists ::argv0] && [file normalize $::argv0] eq [file normalize [info script]]} {
    ::tcllsp::Main
}
