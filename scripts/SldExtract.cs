// SolidWorks drawing structure extractor for the DSH drawing-standards tool.
// Opens a .SLDDRW read-only and emits a JSON digest of drawing data (no images).
// Source is ASCII-only: localized labels are mapped on the JavaScript side, so the
// compiler's ANSI code page never corrupts string literals.
//
// Compile with (see extract-drawing.ps1):
//   Add-Type -Path SldExtract.cs -ReferencedAssemblies SolidWorks.Interop.sldworks.dll,
//     SolidWorks.Interop.swconst.dll, System.Web.Extensions.dll

using System;
using System.Collections.Generic;
using System.IO;
using System.Text;
using System.Runtime.InteropServices;
using System.Web.Script.Serialization;
using SolidWorks.Interop.sldworks;
using SolidWorks.Interop.swconst;

public static class SldExtract
{
    static string T(Func<string> f)
    {
        try { return f() ?? ""; } catch { return ""; }
    }

    // COM interfaces expose GetType() returning int; C# binds that call to
    // object.GetType(), so invoke the interface method explicitly.
    static int ComGetType(object obj, Type iface)
    {
        try
        {
            var mi = iface.GetMethod("GetType");
            return mi == null ? -1 : Convert.ToInt32(mi.Invoke(obj, null));
        }
        catch { return -1; }
    }

    static double D(Func<double> f, double fallback)
    {
        try { return f(); } catch { return fallback; }
    }

    static int I(Func<int> f, int fallback)
    {
        try { return f(); } catch { return fallback; }
    }

    public static string Run(string drawingPath)
    {
        var root = new Dictionary<string, object>();
        var errors = new List<object>();
        root["errors"] = errors;

        ISldWorks sw = null;
        IModelDoc2 model = null;
        string title = "";
        bool openedHere = true;
        try
        {
            sw = new SldWorksClass();
            // A hidden, freshly launched instance does not finish initialising in automation;
            // making it visible lets the model window come up so OpenDoc6 returns.
            try { sw.Visible = true; } catch { }
            // Prefer a drawing already open in SolidWorks: attaching avoids a long hidden load
            // and the blocking OpenDoc6 path on slow-starting sessions.
            IModelDoc2 candidate = null;
            try { candidate = sw.ActiveDoc as IModelDoc2; } catch { }
            if (candidate != null)
            {
                string activePath = "";
                try { activePath = candidate.GetPathName(); } catch { }
                if (!string.IsNullOrEmpty(activePath) &&
                    string.Equals(Path.GetFullPath(activePath), Path.GetFullPath(drawingPath), StringComparison.OrdinalIgnoreCase))
                {
                    model = candidate;
                    openedHere = false;
                }
            }

            if (model == null)
            {
                int errs = 0, warns = 0;
                int opts = (int)swOpenDocOptions_e.swOpenDocOptions_Silent;
                model = (IModelDoc2)sw.OpenDoc6(drawingPath, (int)swDocumentTypes_e.swDocDRAWING, opts, "", ref errs, ref warns);
                if (model == null && (errs & 65536) != 0) // swFileWithSameTitleAlreadyOpen
                {
                    // A same-titled document is already open in this SolidWorks session and
                    // OpenDoc6 refuses to return ours. Attach when the exact path matches;
                    // otherwise report which open document blocks us, so the user can close it.
                    try { model = sw.GetOpenDocumentByName(drawingPath) as IModelDoc2; } catch { }
                    if (model != null)
                    {
                        openedHere = false;
                        errors.Add("attached to the already-open drawing instead of reopening");
                    }
                    else
                    {
                        string stem = Path.GetFileNameWithoutExtension(drawingPath);
                        try
                        {
                            object[] docs = sw.GetDocuments() as object[];
                            if (docs != null)
                            {
                                var conflicts = new List<string>();
                                foreach (object d in docs)
                                {
                                    IModelDoc2 md = d as IModelDoc2;
                                    if (md == null) continue;
                                    string t = "";
                                    try { t = md.GetTitle(); } catch { }
                                    if (!string.IsNullOrEmpty(t) &&
                                        (t == stem || t.StartsWith(stem)))
                                    {
                                        string p = "";
                                        try { p = md.GetPathName(); } catch { }
                                        conflicts.Add(p != "" ? p : t);
                                    }
                                }
                                if (conflicts.Count > 0)
                                {
                                    errors.Add("同名文档已在 SolidWorks 中打开（SolidWorks 不允许同会话打开两个同名文档），请先关闭："
                                        + string.Join("；", conflicts.ToArray()));
                                }
                            }
                        }
                        catch { }
                    }
                }
                if (model == null)
                {
                    errors.Add("OpenDoc6 returned null; errs=" + errs + " warns=" + warns);
                    return Serialize(root);
                }
            }
            title = T(() => model.GetTitle());

            var file = new Dictionary<string, object>();
            file["path"] = drawingPath;
            file["name"] = Path.GetFileName(drawingPath);
            file["title"] = title;
            file["sheetCount"] = 0;
            root["file"] = file;

            IDrawingDoc dd = null;
            try { dd = (IDrawingDoc)model; } catch (Exception ex) { errors.Add("not a drawing doc: " + ex.Message); }
            if (dd == null) { return Serialize(root); }

            object[] sheetNames = AsArray(dd.GetSheetNames());
            file["sheetCount"] = sheetNames.Length;

            var sheets = new List<object>();
            root["sheets"] = sheets;
            foreach (object sno in sheetNames)
            {
                string sn = Convert.ToString(sno);
                var sh = new Dictionary<string, object>();
                sh["name"] = sn;
                sh["customProps"] = new Dictionary<string, string>();
                sh["views"] = new List<object>();
                sh["dimensions"] = new List<object>();
                sh["notes"] = new List<object>();
                sh["annotations"] = new List<object>();
                sh["tables"] = new List<object>();
                sheets.Add(sh);

                try { dd.ActivateSheet(sn); } catch (Exception ex) { errors.Add("ActivateSheet(" + sn + "): " + ex.Message); }

                ISheet sheet = null;
                try { sheet = (ISheet)dd.GetCurrentSheet(); } catch (Exception ex) { errors.Add("GetCurrentSheet: " + ex.Message); }
                if (sheet == null) { sh["error"] = "no current sheet"; continue; }

                sh["template"] = T(() => sheet.GetTemplateName());
                sh["sheetFormat"] = T(() => sheet.GetSheetFormatName());

                try
                {
                    object[] p = AsArray(sheet.GetProperties2());
                    if (p.Length >= 7)
                    {
                        sh["paperSizeCode"] = Convert.ToInt32(p[0]);
                        sh["widthMm"] = Math.Round(Convert.ToDouble(p[5]) * 1000.0, 1);
                        sh["heightMm"] = Math.Round(Convert.ToDouble(p[6]) * 1000.0, 1);
                        double s1 = Convert.ToDouble(p[2]);
                        double s2 = Convert.ToDouble(p[3]);
                        sh["scale1"] = s1;
                        sh["scale2"] = s2;
                        sh["scale"] = RatioText(s1, s2);
                        sh["firstAngle"] = Convert.ToBoolean(p[4]);
                    }
                }
                catch (Exception ex) { errors.Add("GetProperties2: " + ex.Message); }

                // Title-block fields are driven by document custom properties.
                try
                {
                    var props = new Dictionary<string, string>();
                    int cnt = model.GetCustomInfoCount2("");
                    object[] names = AsArray(model.GetCustomInfoNames2(""));
                    foreach (object no in names)
                    {
                        string n = Convert.ToString(no);
                        if (string.IsNullOrEmpty(n)) { continue; }
                        props[n] = T(() => model.GetCustomInfoValue("", n));
                    }
                    sh["customProps"] = props;
                    sh["customPropCount"] = cnt;
                }
                catch (Exception ex) { errors.Add("customProps: " + ex.Message); }

                var seenAnn = new HashSet<string>();
                string refPartPath = "";
                object[] views = AsArray(sheet.GetViews());
                foreach (object vo in views)
                {
                    IView v = null;
                    try { v = (IView)vo; } catch { continue; }
                    if (v == null) { continue; }

                    string vname = T(() => v.GetName2());
                    var vd = new Dictionary<string, object>();
                    vd["name"] = vname;
                    vd["typeCode"] = I(() => v.Type, -1);
                    vd["scale"] = T(() => RatioText(v.ScaleDecimal, 1));
                    string refFull = T(() => v.GetReferencedModelName());
                    vd["referencedModel"] = Path.GetFileName(refFull);
                    if (refPartPath.Length == 0 && refFull.Length > 0 && refFull.ToLowerInvariant().EndsWith(".sldprt") && File.Exists(refFull))
                    {
                        refPartPath = refFull;
                    }
                    try
                    {
                        object[] outline = AsArray(v.GetOutline());
                        if (outline.Length >= 4)
                        {
                            double x1 = Convert.ToDouble(outline[0]);
                            double y1 = Convert.ToDouble(outline[1]);
                            double x2 = Convert.ToDouble(outline[2]);
                            double y2 = Convert.ToDouble(outline[3]);
                            vd["outlineMm"] = Math.Round(Math.Abs(x2 - x1) * 1000.0, 2);
                            vd["outlineHeightMm"] = Math.Round(Math.Abs(y2 - y1) * 1000.0, 2);
                        }
                    }
                    catch { }

                    try
                    {
                        object[] dims = AsArray(v.GetDisplayDimensions());
                        vd["displayDimensionCount"] = dims.Length;
                        foreach (object ddo in dims)
                        {
                            var dimd = ddo as IDisplayDimension;
                            if (dimd == null) { continue; }
                            var d = DimensionInfo(dimd, vname, errors);
                            if (d != null) { ((List<object>)sh["dimensions"]).Add(d); }
                        }
                    }
                    catch (Exception ex) { errors.Add("GetDisplayDimensions: " + ex.Message); }

                    try
                    {
                        object[] anns = AsArray(v.GetAnnotations());
                        vd["annotationCount"] = anns.Length;
                        foreach (object ao in anns)
                        {
                            var info = AnnotationInfo(ao as IAnnotation, vname, seenAnn, sh, errors);
                            if (info != null) { ((List<object>)sh["annotations"]).Add(info); }
                        }
                    }
                    catch (Exception ex) { errors.Add("view.GetAnnotations: " + ex.Message); }

                    ((List<object>)sh["views"]).Add(vd);
                }

                // Sheet-level annotations (notes, symbols placed outside views).
                try
                {
                    object[] anns = AsArray(model.Extension.GetAnnotations());
                    foreach (object ao in anns)
                    {
                        var info = AnnotationInfo(ao as IAnnotation, "<sheet>", seenAnn, sh, errors);
                        if (info != null) { ((List<object>)sh["annotations"]).Add(info); }
                    }
                }
                catch (Exception ex) { errors.Add("sheet annotations: " + ex.Message); }

                // Exact model extents for part drawings: open the referenced part silently,
                // union its body boxes and record the bounding size in mm.
                if (refPartPath.Length > 0)
                {
                    try
                    {
                        int pe = 0, pw = 0;
                        IModelDoc2 partDoc = (IModelDoc2)sw.OpenDoc6(refPartPath, (int)swDocumentTypes_e.swDocPART,
                            (int)swOpenDocOptions_e.swOpenDocOptions_Silent, "", ref pe, ref pw);
                        IPartDoc pd = partDoc as IPartDoc;
                        if (pd != null)
                        {
                            double[] lo = { double.MaxValue, double.MaxValue, double.MaxValue };
                            double[] hi = { double.MinValue, double.MinValue, double.MinValue };
                            foreach (object bo in AsArray(pd.GetBodies2((int)swBodyType_e.swAllBodies, false)))
                            {
                                IBody2 body = bo as IBody2;
                                if (body == null) { continue; }
                                double[] box = body.GetBodyBox() as double[];
                                if (box == null || box.Length < 6) { continue; }
                                for (int k = 0; k < 3; k++)
                                {
                                    lo[k] = Math.Min(lo[k], Math.Min(box[k], box[k + 3]));
                                    hi[k] = Math.Max(hi[k], Math.Max(box[k], box[k + 3]));
                                }
                            }
                            if (lo[0] <= hi[0])
                            {
                                sh["modelExtentsMm"] = new object[] {
                                    Math.Round((hi[0] - lo[0]) * 1000.0, 1),
                                    Math.Round((hi[1] - lo[1]) * 1000.0, 1),
                                    Math.Round((hi[2] - lo[2]) * 1000.0, 1)
                                };
                            }
                        }
                        if (partDoc != null) { sw.CloseDoc(partDoc.GetTitle()); }
                    }
                    catch (Exception ex) { errors.Add("model extents: " + ex.Message); }
                }

                // Tables: title block table, BOM, revision block, hole chart, ...
                try
                {
                    var tables = new List<object>();
                    foreach (object vo in views)
                    {
                        IView v = null;
                        try { v = (IView)vo; } catch { continue; }
                        if (v == null) { continue; }
                        object[] tas = AsArray(v.GetTableAnnotations());
                        foreach (object tao in tas)
                        {
                            var tinfo = TableInfo(tao as ITableAnnotation, errors);
                            if (tinfo != null) { tables.Add(tinfo); }
                        }
                    }
                    try
                    {
                        object bt = sheet.GetBomTable();
                        var bomInfo = BomInfo(bt, errors);
                        if (bomInfo != null) { tables.Add(bomInfo); }
                    }
                    catch (Exception ex) { errors.Add("GetBomTable: " + ex.Message); }
                    sh["tables"] = tables;
                }
                catch (Exception ex) { errors.Add("tables: " + ex.Message); }
            }

            // Layers carry line style and line weight information.
            try
            {
                var layers = new List<object>();
                ILayerMgr lm = model.GetLayerManager() as ILayerMgr;
                if (lm != null)
                {
                    foreach (object lo in AsArray(lm.GetLayerList()))
                    {
                        ILayer l = lo as ILayer;
                        if (l == null) { continue; }
                        var ld = new Dictionary<string, object>();
                        ld["name"] = T(() => l.Name);
                        ld["description"] = T(() => l.Description);
                        ld["color"] = I(() => l.Color, 0);
                        ld["style"] = I(() => l.Style, -1);
                        ld["width"] = I(() => l.Width, -1);
                        ld["visible"] = I(() => l.Visible ? 1 : 0, -1);
                        layers.Add(ld);
                    }
                }
                root["layers"] = layers;
            }
            catch (Exception ex) { errors.Add("layers: " + ex.Message); }
        }
        catch (Exception ex)
        {
            errors.Add("fatal: " + ex.GetType().Name + ": " + ex.Message);
        }
        finally
        {
            try { if (openedHere && sw != null && model != null) { sw.CloseDoc(title); } } catch { }
        }

        return Serialize(root);
    }

    static object DimensionInfo(IDisplayDimension dimd, string view, List<object> errors)
    {
        try
        {
            var d = new Dictionary<string, object>();
            d["view"] = view;
            d["name"] = T(() => dimd.GetNameForSelection());
            d["text"] = T(() => dimd.GetText((int)swDimensionTextParts_e.swDimensionTextAll));
            d["precision"] = I(() => dimd.GetPrimaryPrecision(), -1);
            d["arrowStyle"] = I(() => dimd.GetArrowHeadStyle(), -1);
            d["dimType"] = ComGetType(dimd, typeof(IDisplayDimension));
            try { d["overridden"] = dimd.GetOverride() ? 1 : 0; } catch { }
            try { object hc = dimd.GetHoleCalloutVariables(); d["holeCallout"] = hc == null ? 0 : 1; } catch { }
            try
            {
                IDimension dim = dimd.GetDimension2(0);
                if (dim != null)
                {
                    d["valueMm"] = Math.Round(D(() => dim.GetSystemValue2(""), double.NaN) * 1000.0, 4);
                    int tt = I(() => dim.GetToleranceType(), -1);
                    d["toleranceType"] = tt;
                    d["fit"] = T(() => dim.GetToleranceFitValues());
                    object[] tv = AsArray(dim.GetToleranceValues());
                    if (tv.Length >= 2)
                    {
                        d["tolMinMm"] = Math.Round(Convert.ToDouble(tv[0]) * 1000.0, 4);
                        d["tolMaxMm"] = Math.Round(Convert.ToDouble(tv[1]) * 1000.0, 4);
                    }
                }
            }
            catch (Exception ex) { errors.Add("dimension detail: " + ex.Message); }
            return d;
        }
        catch { return null; }
    }

    static object AnnotationInfo(IAnnotation ann, string view, HashSet<string> seen, Dictionary<string, object> sh, List<object> errors)
    {
        if (ann == null) { return null; }
        try
        {
            string name = T(() => ann.GetName());
            string key = view + "|" + name;
            if (name.Length > 0 && seen.Contains(key)) { return null; }
            if (name.Length > 0) { seen.Add(key); }

            int t = ComGetType(ann, typeof(IAnnotation));
            if (t < 0) { return null; }

            var info = new Dictionary<string, object>();
            info["type"] = t;
            info["view"] = view;
            info["name"] = name;
            try { info["dangling"] = ann.IsDangling() ? 1 : 0; } catch { }

            object spec = null;
            try { spec = ann.GetSpecificAnnotation(); } catch { }

            switch (t)
            {
                case (int)swAnnotationType_e.swDisplayDimension:
                    {
                        var dd = spec as IDisplayDimension;
                        if (dd != null) { info["text"] = T(() => dd.GetText((int)swDimensionTextParts_e.swDimensionTextAll)); }
                        break;
                    }
                case (int)swAnnotationType_e.swNote:
                    {
                        var n = spec as INote;
                        if (n != null)
                        {
                            string txt = T(() => n.GetText());
                            info["text"] = txt;
                            ((List<object>)sh["notes"]).Add(new Dictionary<string, object> {
                                { "text", txt }, { "view", view }, { "name", name }
                            });
                        }
                        break;
                    }
                case (int)swAnnotationType_e.swGTol:
                    {
                        var g = spec as IGtol;
                        if (g != null) { info["text"] = T(() => g.GetText(0)); }
                        break;
                    }
                case (int)swAnnotationType_e.swSFSymbol:
                    {
                        var s = spec as ISFSymbol;
                        if (s != null) { info["text"] = T(() => s.GetText(0)); }
                        break;
                    }
                case (int)swAnnotationType_e.swWeldSymbol:
                    {
                        var w = spec as IWeldSymbol;
                        if (w != null) { info["text"] = T(() => w.GetText(0)); }
                        break;
                    }
                case (int)swAnnotationType_e.swDatumTag:
                    {
                        var dt = spec as IDatumTag;
                        if (dt != null) { info["text"] = T(() => dt.GetLabel()); }
                        break;
                    }
                case (int)swAnnotationType_e.swTableAnnotation:
                    {
                        var tinfo = TableInfo(spec as ITableAnnotation, errors);
                        if (tinfo != null) { ((List<object>)sh["tables"]).Add(tinfo); }
                        break;
                    }
            }
            return info;
        }
        catch (Exception ex)
        {
            errors.Add("annotation: " + ex.Message);
            return null;
        }
    }

    // BOM (bill of materials) rows come from BomTableAnnotation, which does not
    // expose ITableAnnotation, so rows are read one by one.
    static object BomInfo(object bt, List<object> errors)
    {
        if (bt == null) { return null; }
        // The BOM table object arrives as a generic COM object; query the interop
        // interface explicitly because a direct cast does not perform the QI here.
        IBomTableAnnotation bom = bt as IBomTableAnnotation;
        if (bom == null)
        {
            try
            {
                IntPtr punk = Marshal.GetIUnknownForObject(bt);
                Guid iid = typeof(IBomTableAnnotation).GUID;
                IntPtr ppv;
                if (Marshal.QueryInterface(punk, ref iid, out ppv) == 0)
                {
                    bom = (IBomTableAnnotation)Marshal.GetTypedObjectForIUnknown(ppv, typeof(IBomTableAnnotation));
                    Marshal.Release(ppv);
                }
                Marshal.Release(punk);
            }
            catch (Exception ex) { errors.Add("bom qi: " + ex.Message); }
        }
        if (bom == null) { errors.Add("bom interface not available"); return null; }
        try
        {
            var info = new Dictionary<string, object>();
            info["kind"] = "bom";
            var rows = new List<object>();
            var text = new List<string>();
            string sep = "\t";
            string h1 = "\u5E8F\u53F7", h2 = "\u4EE3\u53F7", h3 = "\u6570\u91CF", h4 = "\u6A21\u578B\u6587\u4EF6";
            text.Add(h1 + sep + h2 + sep + h3 + sep + h4);
            for (int r = 0; r < 300; r++)
            {
                string item = "", pn = "";
                object paths;
                try { paths = bom.GetModelPathNames(r, out item, out pn); } catch { break; }
                object[] arr = AsArray(paths);
                int count = arr.Length;
                try { int c2 = bom.GetComponentsCount(r); if (c2 > 0) { count = c2; } } catch { }
                if ((item ?? "").Length == 0 && (pn ?? "").Length == 0 && arr.Length == 0) { break; }
                var files = new List<string>();
                foreach (object po in arr) { files.Add(Path.GetFileName(Convert.ToString(po))); }
                var row = new Dictionary<string, object>();
                row["item"] = item ?? "";
                row["partNumber"] = pn ?? "";
                row["quantity"] = count;
                row["models"] = files;
                rows.Add(row);
                text.Add((item ?? "") + sep + (pn ?? "") + sep + count + sep + string.Join(",", files.ToArray()));
                if (rows.Count >= 200) { break; }
            }
            info["rows"] = rows.Count;
            info["cols"] = 4;
            info["header"] = new object[] { h1, h2, h3, h4 };
            info["text"] = text;
            return info;
        }
        catch (Exception ex) { errors.Add("BomInfo: " + ex.Message); return null; }
    }

    static object TableInfo(ITableAnnotation ta, List<object> errors)
    {
        if (ta == null) { return null; }
        try
        {
            var info = new Dictionary<string, object>();
            int fr = 0, lr = 0, fc = 0, lc = 0;
            try { ta.GetCellRange(ref fr, ref lr, ref fc, ref lc); } catch { }
            info["rows"] = lr - fr + 1;
            info["cols"] = lc - fc + 1;
            info["typeCode"] = I(() => ta.Type, -1);

            var headers = new List<string>();
            try
            {
                for (int c = fc; c <= lc && c < 50; c++) { headers.Add(T(() => ta.GetColumnTitle(c))); }
            }
            catch { }
            info["header"] = headers;

            string tmp = Path.Combine(Path.GetTempPath(), "sldtable_" + Guid.NewGuid().ToString("N") + ".txt");
            try
            {
                ta.SaveAsText(tmp, "\t");
                if (File.Exists(tmp))
                {
                    string[] lines = File.ReadAllLines(tmp, new UTF8Encoding(false));
                    var rows = new List<string>();
                    foreach (string ln in lines)
                    {
                        string s = ln.TrimEnd();
                        if (s.Length > 0) { rows.Add(s); }
                    }
                    info["text"] = rows;
                }
            }
            catch (Exception ex) { errors.Add("table.SaveAsText: " + ex.Message); }
            finally { try { if (File.Exists(tmp)) { File.Delete(tmp); } } catch { } }
            return info;
        }
        catch { return null; }
    }

    static string RatioText(double a, double b)
    {
        if (Math.Abs(a) < 1e-12 || Math.Abs(b) < 1e-12) { return ""; }
        double r = a / b;
        if (Math.Abs(r - 1.0) < 1e-9) { return "1:1"; }
        if (r > 1.0) { return r.ToString("0.##") + ":1"; }
        return "1:" + (1.0 / r).ToString("0.##");
    }
    static object[] AsArray(object o)
    {
        if (o == null) { return new object[0]; }
        Array a = o as Array;
        if (a == null) { return new object[] { o }; }
        var list = new List<object>(a.Length);
        foreach (object x in a) { list.Add(x); }
        return list.ToArray();
    }

    static string Serialize(Dictionary<string, object> data)
    {
        var ser = new JavaScriptSerializer();
        ser.MaxJsonLength = int.MaxValue;
        ser.RecursionLimit = 200;
        return ser.Serialize(data);
    }
}
