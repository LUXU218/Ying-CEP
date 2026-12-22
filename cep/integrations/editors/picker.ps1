$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Windows.Forms
[System.Windows.Forms.Application]::EnableVisualStyles()
$form = [System.Windows.Forms.Form]::new()
$form.Text = '映 · Premiere Pro / 剪映'
$form.StartPosition = 'CenterScreen'
$form.ClientSize = [System.Drawing.Size]::new(560, 354)
$form.FormBorderStyle = 'FixedDialog'
$form.MaximizeBox = $false
$form.Font = [System.Drawing.Font]::new('Microsoft YaHei UI', 9)
$form.AutoScaleMode = 'Dpi'

function Add-EditorControl($kind, $label, $x, $y, $w, $h) {
    $control = New-Object "System.Windows.Forms.$kind"
    $control.SetBounds($x, $y, $w, $h)
    $control.Text = $label
    $form.Controls.Add($control)
    return $control
}

$pick = Add-EditorControl Button '选择媒体或任务…' 16 16 154 30
$remove = Add-EditorControl Button '移除所选' 446 16 98 30
$list = Add-EditorControl ListBox '' 16 54 528 122
$list.HorizontalScrollbar = $true
$list.SelectionMode = 'MultiExtended'
$beats = Add-EditorControl CheckBox '检测节拍' 16 183 112 26
$cuts = Add-EditorControl CheckBox '按镜头分段' 139 183 130 26
$audio = Add-EditorControl CheckBox '提取 WAV 音轨' 284 183 148 26
$label = Add-EditorControl Label '时间表帧率' 16 225 85 28
$rate = Add-EditorControl ComboBox '' 108 221 112 28
$rate.Items.AddRange(@('23.976','24','25','29.97','30','50','59.94','60'))
$rate.Text = '30'
$output = Add-EditorControl TextBox '' 16 260 402 26
$output.ReadOnly = $true
$browse = Add-EditorControl Button '输出目录…' 426 257 118 30
$export = Add-EditorControl Button '生成交接包' 394 304 150 34
$pick.Add_Click({
    $dialog = [System.Windows.Forms.OpenFileDialog]::new()
    $dialog.Multiselect = $true
    $dialog.Filter = '媒体、字幕与任务|*.mp4;*.mov;*.mkv;*.webm;*.avi;*.mxf;*.m4v;*.wav;*.mp3;*.flac;*.aac;*.aif;*.aiff;*.ogg;*.m4a;*.png;*.jpg;*.jpeg;*.tif;*.tiff;*.webp;*.gif;*.bmp;*.exr;*.psd;*.srt;*.json'
    if ($dialog.ShowDialog($form) -eq 'OK') {
        foreach ($file in $dialog.FileNames) {
            if (-not $list.Items.Contains($file)) { [void]$list.Items.Add($file) }
        }
    }
    $dialog.Dispose()
})
$remove.Add_Click({
    while ($list.SelectedIndex -ge 0) { $list.Items.RemoveAt($list.SelectedIndex) }
})
$browse.Add_Click({
    $folder = [System.Windows.Forms.FolderBrowserDialog]::new()
    $folder.Description = '选择交接包输出目录'
    if ($folder.ShowDialog($form) -eq 'OK') { $output.Text = $folder.SelectedPath }
    $folder.Dispose()
})
$export.Add_Click({
    if (!$list.Items.Count -or !$output.Text -or $rate.Text -notmatch '^\d+(\.\d+)?$') {
        [void][System.Windows.Forms.MessageBox]::Show($form, '请选择输入文件、输出目录并填写帧率。')
        return
    }
    $form.DialogResult = 'OK'
})
if ($form.ShowDialog() -eq 'OK') {
    [ordered]@{
        output = $output.Text
        files = @($list.Items)
        fps = [double]$rate.Text
        beats = $beats.Checked
        split = $cuts.Checked
        extract = $audio.Checked
    } | ConvertTo-Json -Compress
}
$form.Dispose()
